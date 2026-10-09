#![allow(unexpected_cfgs)]

//! Independently written model of one-buy round rewards on an SPL bonding curve.
//! This is not the production 1buy source or a Pump.fun integration.
//! All token transfers, curve reserves, qualifying buyers and payouts are
//! enforced by this program. Creator-fee rate is 30 basis points (0.3%).
//! The creator holds no tokens at launch; all supply sits in the curve pool.
//! Buyback and burn are gated by a separate buyback authority stored on-chain.
//! The buyback authority must sign initialize and can never trade or win a round.
//! The treasury is an exclusion address only and has no buyback role.
//! Buyback carries a price guard: its instruction data holds the minimum tokens to burn.
//! Every instruction ends by proving the vault still holds rent plus all tracked funds.

use solana_program::{
    account_info::{next_account_info, AccountInfo}, bpf_loader_upgradeable, clock::Clock,
    entrypoint, entrypoint::ProgramResult, msg, program::{invoke, invoke_signed},
    program_error::ProgramError, program_pack::Pack, pubkey::Pubkey,
    rent::Rent, system_instruction, system_program, sysvar::Sysvar,
};
use spl_token::state::{Account as TokenAccount, Mint};

entrypoint!(process_instruction);

const STATE_SIZE: usize = 352;
const MAGIC: &[u8; 8] = b"1BUYV002";
const ROUND_SECONDS: i64 = 30;
const MIN_BUY: u64 = 50_000_000;
const VIRTUAL_SOL: u64 = 30_000_000_000;
const VIRTUAL_TOKENS: u64 = 1_073_000_000_000_000;
// Full supply (six decimals). At launch every base unit sits in the curve pool.
const TOTAL_SUPPLY: u64 = 1_000_000_000_000_000;
const SEED: &[u8] = b"onebuy-state";

// Stable custom error codes, decoded by the local adapter.
const BAD_ACCOUNT: u32 = 1;
const BAD_STATE: u32 = 2;
const ROUND_ACTIVE: u32 = 3;
const BAD_AMOUNT: u32 = 4;
const LOW_LIQUIDITY: u32 = 5;
const SLIPPAGE: u32 = 6;
const UNAUTHORIZED: u32 = 7;
const OVERFLOW: u32 = 8;

fn err(code: u32) -> ProgramError { ProgramError::Custom(code) }
fn add(a: u64, b: u64) -> Result<u64, ProgramError> { a.checked_add(b).ok_or(err(OVERFLOW)) }
fn sub(a: u64, b: u64) -> Result<u64, ProgramError> { a.checked_sub(b).ok_or(err(LOW_LIQUIDITY)) }
fn calc(a: u64, b: u64, denominator: u64) -> Result<u64, ProgramError> {
    if denominator == 0 { return Err(err(BAD_AMOUNT)); }
    u64::try_from((a as u128) * (b as u128) / (denominator as u128)).map_err(|_| err(OVERFLOW))
}

// Buyback instruction data: tag 4 (1 byte), amount in lamports (u64 LE), min_burned in base units (u64 LE).
const BUYBACK_DATA_LEN: usize = 17;
fn buyback_args(data: &[u8]) -> Result<(u64, u64), ProgramError> {
    if data.len() != BUYBACK_DATA_LEN { return Err(ProgramError::InvalidInstructionData); }
    Ok((read_u64(data, 1), read_u64(data, 9)))
}
// Tokens a buyback of `amount` lamports burns at the given virtual reserves. Rounds down, like every quote here.
fn burn_quote(virtual_sol: u64, virtual_tokens: u64, amount: u64) -> Result<u64, ProgramError> {
    calc(virtual_tokens, amount, add(virtual_sol, amount)?)
}
// The buyback price guard. The authority computes min_burned off-chain from a quote and a tolerance, so a trader
// who moves the curve between that quote and execution cannot make the burn cheaper than the tolerance allows.
fn burn_meets_minimum(burned: u64, min_burned: u64) -> bool { burned >= min_burned }

#[derive(Clone)]
struct State {
    creator: Pubkey, treasury: Pubkey, mint: Pubkey, pool: Pubkey,
    round_start: i64, round_id: u64, leader: Pubkey,
    round_fees: u64, reserve_fees: u64, total_rewards: u64, total_fees: u64,
    virtual_sol: u64, virtual_tokens: u64, real_sol: u64, total_burned: u64,
    last_winner: Pubkey, last_reward: u64, last_settled_round: u64,
    settlements: u64, bump: u8,
    // Offset 320. The only key that may trigger buyback/burn. Never the treasury key.
    buyback_authority: Pubkey,
}

fn read_u64(data: &[u8], offset: usize) -> u64 { u64::from_le_bytes(data[offset..offset+8].try_into().unwrap()) }
fn read_pk(data: &[u8], offset: usize) -> Pubkey { Pubkey::new_from_array(data[offset..offset+32].try_into().unwrap()) }
fn write_u64(data: &mut [u8], offset: usize, value: u64) { data[offset..offset+8].copy_from_slice(&value.to_le_bytes()); }
fn write_pk(data: &mut [u8], offset: usize, value: Pubkey) { data[offset..offset+32].copy_from_slice(value.as_ref()); }

impl State {
    fn read(info: &AccountInfo, program_id: &Pubkey) -> Result<Self, ProgramError> {
        if info.owner != program_id || info.data_len() != STATE_SIZE { return Err(err(BAD_STATE)); }
        let d = info.try_borrow_data()?;
        if &d[0..8] != MAGIC { return Err(err(BAD_STATE)); }
        let result = Self {
            creator: read_pk(&d,8), treasury: read_pk(&d,40), mint: read_pk(&d,72), pool: read_pk(&d,104),
            round_start: read_u64(&d,136) as i64, round_id: read_u64(&d,144), leader: read_pk(&d,152),
            round_fees: read_u64(&d,184), reserve_fees: read_u64(&d,192), total_rewards: read_u64(&d,200),
            total_fees: read_u64(&d,208), virtual_sol: read_u64(&d,216), virtual_tokens: read_u64(&d,224),
            real_sol: read_u64(&d,232), total_burned: read_u64(&d,240), last_winner: read_pk(&d,248),
            last_reward: read_u64(&d,280), last_settled_round: read_u64(&d,288), settlements: read_u64(&d,296), bump:d[304],
            buyback_authority: read_pk(&d,320),
        };
        let expected = Pubkey::create_program_address(&[SEED, &[result.bump]], program_id).map_err(|_| err(BAD_STATE))?;
        if expected != *info.key { return Err(err(BAD_STATE)); }
        Ok(result)
    }
    fn write(&self, info: &AccountInfo) -> ProgramResult {
        let mut d = info.try_borrow_mut_data()?;
        d[0..8].copy_from_slice(MAGIC);
        write_pk(&mut d,8,self.creator); write_pk(&mut d,40,self.treasury);
        write_pk(&mut d,72,self.mint); write_pk(&mut d,104,self.pool);
        write_u64(&mut d,136,self.round_start as u64); write_u64(&mut d,144,self.round_id);
        write_pk(&mut d,152,self.leader); write_u64(&mut d,184,self.round_fees);
        write_u64(&mut d,192,self.reserve_fees); write_u64(&mut d,200,self.total_rewards);
        write_u64(&mut d,208,self.total_fees); write_u64(&mut d,216,self.virtual_sol);
        write_u64(&mut d,224,self.virtual_tokens); write_u64(&mut d,232,self.real_sol);
        write_u64(&mut d,240,self.total_burned); write_pk(&mut d,248,self.last_winner);
        write_u64(&mut d,280,self.last_reward); write_u64(&mut d,288,self.last_settled_round);
        write_u64(&mut d,296,self.settlements); d[304]=self.bump;
        write_pk(&mut d,320,self.buyback_authority);
        Ok(())
    }
}

fn require_signer(info: &AccountInfo) -> ProgramResult {
    if !info.is_signer { return Err(ProgramError::MissingRequiredSignature); } Ok(())
}
// The buyback authority may never trade. Otherwise it could buy, trigger its own buyback, and sell,
// or buy late in a round and win the pot.
fn trade_allowed(wallet: &Pubkey, buyback_authority: &Pubkey) -> bool { wallet != buyback_authority }
// initialize keeps the buyback key out of every other role it names: payer (upgrade authority),
// creator, treasury, and the accounts it creates or checks. The default key is never valid.
fn buyback_key_is_distinct(buyback: &Pubkey, others: &[&Pubkey]) -> bool {
    *buyback != Pubkey::default() && others.iter().all(|other| *other != buyback)
}
// How initialize brings a pre-funded, empty vault to exactly rent.
#[derive(Debug, PartialEq)]
enum Prefund { Refund(u64), Top(u64), Exact }
fn prefund_plan(current: u64, rent: u64) -> Prefund {
    if current > rent { Prefund::Refund(current - rent) }
    else if current < rent { Prefund::Top(rent - current) }
    else { Prefund::Exact }
}
// Returns the token amount the pool holds, read once so callers need not unpack the pool again.
fn check_token<'a>(state: &State, state_info: &AccountInfo<'a>, mint: &AccountInfo<'a>, pool: &AccountInfo<'a>, token: &AccountInfo<'a>) -> Result<u64, ProgramError> {
    if *token.key != spl_token::id() || *mint.key != state.mint || *pool.key != state.pool
        || mint.owner != token.key || pool.owner != token.key { return Err(err(BAD_ACCOUNT)); }
    let pool_data = TokenAccount::unpack(&pool.try_borrow_data()?)?;
    if pool_data.mint != state.mint || pool_data.owner != *state_info.key { return Err(err(BAD_ACCOUNT)); }
    Ok(pool_data.amount)
}

// Whether the runtime will accept a lamport credit to the leader. Only the account itself decides this: a
// caller cannot make a leader unpayable. A leader reaches the slot by paying from a system-owned account with no data,
// and only the key of that account can change it afterwards. The credit fails for an executable account, such as a leader that
// deployed itself as a program after its buy, and a zero balance cannot take a small credit. Without this
// rule either case would make every settlement, trade (sells too) and buyback fail until the account changed back,
// which for an executable account is never. An account owned by any other program is also rolled forward.
// A caller must not add is_writable here: it is caller-chosen, and a read-only winner would forfeit the pot of the leader.
fn leader_is_payable(lamports: u64, owner: &Pubkey, executable: bool) -> bool {
    lamports > 0 && !executable && *owner == system_program::id()
}

// The vault must hold rent plus everything the state tracks. Surplus (untracked donations) is allowed; a shortfall never is.
fn vault_is_solvent(lamports: u64, rent: u64, real_sol: u64, round_fees: u64, reserve_fees: u64) -> bool {
    let tracked = (real_sol as u128) + (round_fees as u128) + (reserve_fees as u128);
    (lamports as u128) >= (rent as u128) + tracked
}
// Last step of every instruction that changes state, run after the final payout. It makes a payout larger than the
// tracked decrease impossible, whatever the cause.
fn finish(state: &State, vault: &AccountInfo) -> ProgramResult {
    let rent = Rent::get()?.minimum_balance(STATE_SIZE);
    if !vault_is_solvent(vault.lamports(), rent, state.real_sol, state.round_fees, state.reserve_fees) { return Err(err(BAD_STATE)); }
    state.write(vault)
}

// Debit only the program-owned vault. Accounting plus rent must always match.
fn pay(state_info: &AccountInfo, recipient: &AccountInfo, lamports: u64) -> ProgramResult {
    if lamports == 0 { return Ok(()); }
    let minimum = Rent::get()?.minimum_balance(STATE_SIZE);
    let available = state_info.lamports().checked_sub(minimum).ok_or(err(LOW_LIQUIDITY))?;
    if available < lamports { return Err(err(LOW_LIQUIDITY)); }
    **state_info.try_borrow_mut_lamports()? = sub(state_info.lamports(), lamports)?;
    **recipient.try_borrow_mut_lamports()? = add(recipient.lamports(), lamports)?;
    Ok(())
}

// Advance accounting first and return a deferred payout. Moving lamports before
// a subsequent CPI can leave that CPI's account subset unbalanced (the vault is
// included, while the previous round's winner is not). Every CPI-bearing caller
// must therefore apply this payout only after its final CPI has completed.
fn settle_expired(state: &mut State, winner: &AccountInfo, now: i64) -> Result<Option<u64>, ProgramError> {
    let elapsed = (now - state.round_start) / ROUND_SECONDS;
    if elapsed < 1 { return Ok(None); }
    let mut deferred_reward = 0;
    // A leader the runtime cannot credit would fail the whole instruction and freeze settlement, trades, and
    // buybacks. That covers a wallet with zero lamports (an uninitialized account refuses a rent-paying balance),
    // and a leader that after its buy became executable or was assigned to another program (see leader_is_payable).
    // Such a leader is handled like a round with no qualifying buyer: nobody is paid and the fee pot
    // rolls forward into the next round.
    let mut payable_leader = false;
    if state.leader != Pubkey::default() {
        if state.leader != *winner.key { return Err(err(BAD_ACCOUNT)); }
        if leader_is_payable(winner.lamports(), winner.owner, winner.executable) { payable_leader = true; }
        else if winner.lamports() == 0 { msg!("leader {} holds no lamports; round fees roll forward",state.leader); }
        else { msg!("leader {} cannot receive lamports; round fees roll forward",state.leader); }
    }
    if payable_leader {
        let reward = calc(state.round_fees,80,100)?;
        deferred_reward = reward;
        state.reserve_fees = add(state.reserve_fees,sub(state.round_fees,reward)?)?;
        state.total_rewards = add(state.total_rewards,reward)?;
        state.last_winner = state.leader;
        state.last_reward = reward;
        state.round_fees = 0;
    } else {
        // No qualifying buyer: all accumulated fees remain in the next pot.
        state.last_winner = Pubkey::default();
        state.last_reward = 0;
    }
    state.last_settled_round = state.round_id;
    state.settlements = add(state.settlements,elapsed as u64)?;
    state.round_start += elapsed * ROUND_SECONDS;
    state.round_id = add(state.round_id,elapsed as u64)?;
    state.leader = Pubkey::default();
    msg!("round settled; reward {}; next {}",state.last_reward,state.round_id);
    Ok(Some(deferred_reward))
}

pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    if data.is_empty() { return Err(ProgramError::InvalidInstructionData); }
    match data[0] {
        0 => initialize(program_id,accounts),
        1 | 2 => trade(program_id,accounts,data),
        3 => settle(program_id,accounts),
        4 => buyback(program_id,accounts,data),
        _ => Err(ProgramError::InvalidInstructionData),
    }
}

// The loader stores the upgrade authority in the ProgramData account, which it derives from
// this program's id. Its bincode encoding of UpgradeableLoaderState::ProgramData { slot: u64,
// upgrade_authority_address: Option<Pubkey> } is a u32 variant tag (3) at bytes 0..4, the slot
// at 4..12, an Option tag at byte 12 (1 = Some), and the authority at 13..45. A finalized
// program has None and therefore never matches.
fn upgrade_authority_matches(data: &[u8], authority: &Pubkey) -> bool {
    data.len() >= 45 && u32::from_le_bytes(data[0..4].try_into().unwrap()) == 3
        && data[12] == 1 && &data[13..45] == authority.as_ref()
}

// initialize chooses the creator, treasury and buyback authority addresses, so only the upgrade authority may run it.
fn require_upgrade_authority(program_id: &Pubkey, payer: &AccountInfo, programdata: &AccountInfo) -> ProgramResult {
    let (expected,_)=Pubkey::find_program_address(&[program_id.as_ref()],&bpf_loader_upgradeable::id());
    if *programdata.key != expected || programdata.owner != &bpf_loader_upgradeable::id() { return Err(err(BAD_ACCOUNT)); }
    if !upgrade_authority_matches(&programdata.try_borrow_data()?,payer.key) { return Err(err(UNAUTHORIZED)); }
    Ok(())
}

// Accounts: payer (signer, writable), vault (writable), mint, pool, creator, treasury, system, token,
// programdata (read-only), buyback authority (signer, read-only). The buyback authority must sign, which
// proves possession of its key before the market goes live.
fn initialize(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let iter=&mut accounts.iter();
    let payer=next_account_info(iter)?; let vault=next_account_info(iter)?;
    let mint=next_account_info(iter)?; let pool=next_account_info(iter)?;
    let creator=next_account_info(iter)?; let treasury=next_account_info(iter)?;
    let system=next_account_info(iter)?; let token=next_account_info(iter)?;
    let programdata=next_account_info(iter)?; let buyback=next_account_info(iter)?;
    require_signer(payer)?;
    require_signer(buyback)?;
    require_upgrade_authority(program_id,payer,programdata)?;
    if *creator.key==Pubkey::default() || *treasury.key==Pubkey::default() { return Err(err(BAD_ACCOUNT)); }
    // Buyback authority is a separate key from the payer (upgrade authority), creator, treasury, and every
    // other account named here. The treasury is exclusion-only.
    if !buyback_key_is_distinct(buyback.key,&[payer.key,creator.key,treasury.key,vault.key,mint.key,pool.key,system.key,token.key,programdata.key]) {
        return Err(err(BAD_ACCOUNT));
    }
    let (expected,bump)=Pubkey::find_program_address(&[SEED],program_id);
    if *vault.key != expected || *system.key != system_program::id() || *token.key != spl_token::id()
        || mint.owner != token.key || pool.owner != token.key { return Err(err(BAD_ACCOUNT)); }
    let mint_data=Mint::unpack(&mint.try_borrow_data()?)?;
    let pool_data=TokenAccount::unpack(&pool.try_borrow_data()?)?;
    // The creator holds no tokens at launch: the pool must hold the entire supply.
    if mint_data.decimals != 6 || mint_data.mint_authority.is_some() || mint_data.freeze_authority.is_some()
        || mint_data.supply != TOTAL_SUPPLY || pool_data.amount != TOTAL_SUPPLY
        || pool_data.mint != *mint.key || pool_data.owner != *vault.key
        || pool_data.delegate.is_some() || pool_data.delegated_amount != 0 || pool_data.close_authority.is_some()
        || pool_data.state != spl_token::state::AccountState::Initialized { return Err(err(BAD_ACCOUNT)); }
    let state_rent=Rent::get()?.minimum_balance(STATE_SIZE);
    if vault.lamports()==0 {
        invoke_signed(&system_instruction::create_account(payer.key,vault.key,state_rent,STATE_SIZE as u64,program_id),
            &[payer.clone(),vault.clone(),system.clone()],&[&[SEED,&[bump]]])?;
    } else {
        // Anyone can transfer lamports to the vault address before initialization, and System
        // create_account refuses an account that already holds lamports. Such a vault must be an
        // empty system account. Bring it to exactly rent, then allocate and assign it to this program.
        // Surplus goes back to the payer: the accounting identity holds only when the vault holds
        // rent plus tracked SOL, so untracked lamports must not remain in it.
        if *vault.owner!=system_program::id() || vault.data_len()!=0 { return Err(err(BAD_ACCOUNT)); }
        match prefund_plan(vault.lamports(),state_rent) {
            Prefund::Refund(surplus) => invoke_signed(&system_instruction::transfer(vault.key,payer.key,surplus),&[vault.clone(),payer.clone(),system.clone()],&[&[SEED,&[bump]]])?,
            Prefund::Top(shortfall) => invoke(&system_instruction::transfer(payer.key,vault.key,shortfall),&[payer.clone(),vault.clone(),system.clone()])?,
            Prefund::Exact => {}
        }
        invoke_signed(&system_instruction::allocate(vault.key,STATE_SIZE as u64),&[vault.clone(),system.clone()],&[&[SEED,&[bump]]])?;
        invoke_signed(&system_instruction::assign(vault.key,program_id),&[vault.clone(),system.clone()],&[&[SEED,&[bump]]])?;
    }
    let start=Clock::get()?.unix_timestamp.div_euclid(ROUND_SECONDS)*ROUND_SECONDS;
    State {
        creator:*creator.key,treasury:*treasury.key,mint:*mint.key,pool:*pool.key,
        round_start:start,round_id:(start/ROUND_SECONDS) as u64,leader:Pubkey::default(),
        round_fees:0,reserve_fees:0,total_rewards:0,total_fees:0,
        virtual_sol:VIRTUAL_SOL,virtual_tokens:VIRTUAL_TOKENS,real_sol:0,total_burned:0,
        last_winner:Pubkey::default(),last_reward:0,last_settled_round:0,settlements:0,bump,
        buyback_authority:*buyback.key,
    }.write(vault)
}

fn trade(program_id:&Pubkey,accounts:&[AccountInfo],data:&[u8]) -> ProgramResult {
    if data.len()!=17 { return Err(ProgramError::InvalidInstructionData); }
    let amount=read_u64(data,1); let min_out=read_u64(data,9);
    if amount==0 { return Err(err(BAD_AMOUNT)); }
    let iter=&mut accounts.iter();
    let wallet=next_account_info(iter)?; let vault=next_account_info(iter)?;
    let mint=next_account_info(iter)?; let pool=next_account_info(iter)?;
    let user_token=next_account_info(iter)?; let winner=next_account_info(iter)?;
    let system=next_account_info(iter)?; let token=next_account_info(iter)?;
    require_signer(wallet)?;
    if *system.key!=system_program::id() || user_token.owner != token.key { return Err(err(BAD_ACCOUNT)); }
    let mut s=State::read(vault,program_id)?;
    if !trade_allowed(wallet.key,&s.buyback_authority) { return Err(err(UNAUTHORIZED)); }
    let pool_tokens=check_token(&s,vault,mint,pool,token)?;
    let user_data=TokenAccount::unpack(&user_token.try_borrow_data()?)?;
    if user_data.mint != s.mint || user_data.owner != *wallet.key { return Err(err(BAD_ACCOUNT)); }
    let now=Clock::get()?.unix_timestamp;
    let deferred_reward = settle_expired(&mut s,winner,now)?.unwrap_or(0);
    if data[0]==1 {
        let fee=calc(amount,30,10_000)?; let net=sub(amount,fee)?;
        let out=calc(s.virtual_tokens,net,add(s.virtual_sol,net)?)?;
        if out==0 || out<min_out { return Err(err(SLIPPAGE)); }
        if pool_tokens<out { return Err(err(LOW_LIQUIDITY)); }
        invoke(&system_instruction::transfer(wallet.key,vault.key,amount),&[wallet.clone(),vault.clone(),system.clone()])?;
        invoke_signed(&spl_token::instruction::transfer(token.key,pool.key,user_token.key,vault.key,&[],out)?,
            &[pool.clone(),user_token.clone(),vault.clone(),token.clone()],&[&[SEED,&[s.bump]]])?;
        s.virtual_sol=add(s.virtual_sol,net)?; s.virtual_tokens=sub(s.virtual_tokens,out)?;
        s.real_sol=add(s.real_sol,net)?; s.round_fees=add(s.round_fees,fee)?; s.total_fees=add(s.total_fees,fee)?;
        // Creator and treasury are address-only exclusions from winning. The treasury has no other role.
        // The buyback authority cannot reach this line: trade_allowed rejects it above.
        if amount>=MIN_BUY && *wallet.key!=s.creator && *wallet.key!=s.treasury { s.leader=*wallet.key; }
        msg!("buy; lamports {}; tokens {}; fee {}",amount,out,fee);
    } else {
        let gross=calc(s.virtual_sol,amount,add(s.virtual_tokens,amount)?)?;
        let fee=calc(gross,30,10_000)?; let net=sub(gross,fee)?;
        if net==0 || net<min_out { return Err(err(SLIPPAGE)); }
        if s.real_sol<gross { return Err(err(LOW_LIQUIDITY)); }
        invoke(&spl_token::instruction::transfer(token.key,user_token.key,pool.key,wallet.key,&[],amount)?,
            &[user_token.clone(),pool.clone(),wallet.clone(),token.clone()])?;
        pay(vault,wallet,net)?;
        s.virtual_sol=sub(s.virtual_sol,gross)?; s.virtual_tokens=add(s.virtual_tokens,amount)?;
        s.real_sol=sub(s.real_sol,gross)?; s.round_fees=add(s.round_fees,fee)?; s.total_fees=add(s.total_fees,fee)?;
        msg!("sell; tokens {}; lamports {}; fee {}",amount,net,fee);
    }
    pay(vault,winner,deferred_reward)?;
    finish(&s,vault)
}

fn settle(program_id:&Pubkey,accounts:&[AccountInfo]) -> ProgramResult {
    let iter=&mut accounts.iter(); let vault=next_account_info(iter)?; let winner=next_account_info(iter)?;
    let mut s=State::read(vault,program_id)?;
    let reward = settle_expired(&mut s,winner,Clock::get()?.unix_timestamp)?.ok_or(err(ROUND_ACTIVE))?;
    pay(vault,winner,reward)?;
    finish(&s,vault)
}

// Accounts: buyback authority (signer, first), vault, mint, pool, winner, token.
// Data: tag 4, amount (u64 LE), min_burned (u64 LE). The call fails with SLIPPAGE when the burn is below min_burned.
// Only the buyback authority stored at initialize may trigger buyback/burn. It cannot trade (see trade).
fn buyback(program_id:&Pubkey,accounts:&[AccountInfo],data:&[u8]) -> ProgramResult {
    let (amount,min_burned)=buyback_args(data)?;
    let iter=&mut accounts.iter(); let authority=next_account_info(iter)?; let vault=next_account_info(iter)?;
    let mint=next_account_info(iter)?; let pool=next_account_info(iter)?; let winner=next_account_info(iter)?;
    let token=next_account_info(iter)?;
    require_signer(authority)?;
    let mut s=State::read(vault,program_id)?;
    if *authority.key != s.buyback_authority { return Err(err(UNAUTHORIZED)); }
    let pool_tokens=check_token(&s,vault,mint,pool,token)?;
    let deferred_reward = settle_expired(&mut s,winner,Clock::get()?.unix_timestamp)?.unwrap_or(0);
    if amount==0 || amount>s.reserve_fees { return Err(err(BAD_AMOUNT)); }
    let burned=burn_quote(s.virtual_sol,s.virtual_tokens,amount)?;
    if burned==0 { return Err(err(BAD_AMOUNT)); }
    if !burn_meets_minimum(burned,min_burned) { return Err(err(SLIPPAGE)); }
    if pool_tokens<burned { return Err(err(LOW_LIQUIDITY)); }
    invoke_signed(&spl_token::instruction::burn(token.key,pool.key,mint.key,vault.key,&[],burned)?,
        &[pool.clone(),mint.clone(),vault.clone(),token.clone()],&[&[SEED,&[s.bump]]])?;
    s.reserve_fees=sub(s.reserve_fees,amount)?; s.real_sol=add(s.real_sol,amount)?;
    s.virtual_sol=add(s.virtual_sol,amount)?; s.virtual_tokens=sub(s.virtual_tokens,burned)?;
    s.total_burned=add(s.total_burned,burned)?;
    msg!("manual buyback; lamports {}; burned {}",amount,burned);
    pay(vault,winner,deferred_reward)?;
    finish(&s,vault)
}

#[cfg(test)]
mod tests {
    use super::*;

    // ProgramData header followed by program bytes, as the loader writes it.
    fn programdata(tag: u32, authority: Option<&Pubkey>) -> Vec<u8> {
        let mut data = tag.to_le_bytes().to_vec();
        data.extend_from_slice(&7u64.to_le_bytes());
        match authority {
            Some(key) => { data.push(1); data.extend_from_slice(key.as_ref()); }
            None => data.push(0),
        }
        data.resize(60, 0xEE);
        data
    }

    #[test]
    fn upgrade_authority_must_match_programdata_header() {
        let authority = Pubkey::new_from_array([9; 32]);
        let other = Pubkey::new_from_array([8; 32]);
        assert!(upgrade_authority_matches(&programdata(3, Some(&authority)), &authority));
        assert!(!upgrade_authority_matches(&programdata(3, Some(&authority)), &other));
        assert!(!upgrade_authority_matches(&programdata(3, None), &authority));
        assert!(!upgrade_authority_matches(&programdata(2, Some(&authority)), &authority));
        assert!(!upgrade_authority_matches(&programdata(3, Some(&authority))[..44], &authority));
    }

    fn round_state(leader: Pubkey, round_fees: u64) -> State {
        State {
            creator: Pubkey::default(), treasury: Pubkey::default(), mint: Pubkey::default(), pool: Pubkey::default(),
            round_start: 0, round_id: 0, leader, round_fees, reserve_fees: 0, total_rewards: 0, total_fees: round_fees,
            virtual_sol: VIRTUAL_SOL, virtual_tokens: VIRTUAL_TOKENS, real_sol: 0, total_burned: 0,
            last_winner: Pubkey::default(), last_reward: 0, last_settled_round: 0, settlements: 0, bump: 0,
            buyback_authority: Pubkey::default(),
        }
    }

    #[test]
    fn v2_layout_is_352_bytes_with_magic_1buyv002() {
        assert_eq!(STATE_SIZE, 352);
        assert_eq!(MAGIC, b"1BUYV002");
        assert_eq!(TOTAL_SUPPLY, 1_000_000_000_000_000);
    }

    #[test]
    fn buyback_authority_round_trips_at_offset_320_without_touching_bump() {
        let program_id = Pubkey::new_from_array([3; 32]);
        let (vault, bump) = Pubkey::find_program_address(&[SEED], &program_id);
        let authority = Pubkey::new_from_array([0x5A; 32]);
        let mut s = round_state(Pubkey::default(), 0);
        s.bump = bump;
        s.buyback_authority = authority;
        let owner = program_id;
        let mut lamports = 0u64;
        let mut data = vec![0u8; STATE_SIZE];
        {
            let info = AccountInfo::new(&vault, false, true, &mut lamports, &mut data, &owner, false, 0);
            s.write(&info).unwrap();
        }
        assert_eq!(&data[0..8], &MAGIC[..]);
        assert_eq!(data[304], bump);
        assert!(data[305..320].iter().all(|byte| *byte == 0));
        assert_eq!(&data[320..352], authority.as_ref());
        let info = AccountInfo::new(&vault, false, false, &mut lamports, &mut data, &owner, false, 0);
        let back = State::read(&info, &program_id).unwrap();
        assert_eq!(back.buyback_authority, authority);
        assert_eq!(back.bump, bump);
    }

    #[test]
    fn v1_ledgers_are_rejected_by_the_v2_reader() {
        let program_id = Pubkey::new_from_array([3; 32]);
        let (vault, bump) = Pubkey::find_program_address(&[SEED], &program_id);
        let mut s = round_state(Pubkey::default(), 0);
        s.bump = bump;
        let owner = program_id;
        let mut lamports = 0u64;
        let mut data = vec![0u8; STATE_SIZE];
        {
            let info = AccountInfo::new(&vault, false, true, &mut lamports, &mut data, &owner, false, 0);
            s.write(&info).unwrap();
        }
        data[0..8].copy_from_slice(b"1BUYV001");
        let info = AccountInfo::new(&vault, false, false, &mut lamports, &mut data, &owner, false, 0);
        assert_eq!(State::read(&info, &program_id).err(), Some(err(BAD_STATE)));
    }

    #[test]
    fn zero_balance_leader_rolls_round_fees_forward() {
        let leader = Pubkey::new_from_array([7; 32]);
        let owner = Pubkey::default();
        let mut s = round_state(leader, 1_000);
        let mut lamports = 0u64;
        let mut data: Vec<u8> = Vec::new();
        let info = AccountInfo::new(&leader, false, true, &mut lamports, &mut data, &owner, false, 0);
        assert_eq!(settle_expired(&mut s, &info, 30), Ok(Some(0)));
        assert_eq!(s.leader, Pubkey::default());
        assert_eq!(s.last_winner, Pubkey::default());
        assert_eq!(s.last_reward, 0);
        assert_eq!(s.round_fees, 1_000);
        assert_eq!(s.reserve_fees, 0);
        assert_eq!(s.round_id, 1);
        assert_eq!(s.round_start, 30);
    }

    #[test]
    fn funded_leader_receives_eighty_percent_and_reserve_keeps_rest() {
        let leader = Pubkey::new_from_array([7; 32]);
        let owner = Pubkey::default();
        let mut s = round_state(leader, 1_000);
        // A rent-exempt plain wallet, the smallest balance a real leader can hold and still be payable.
        let mut lamports = Rent::default().minimum_balance(0);
        let mut data: Vec<u8> = Vec::new();
        let info = AccountInfo::new(&leader, false, true, &mut lamports, &mut data, &owner, false, 0);
        assert_eq!(settle_expired(&mut s, &info, 30), Ok(Some(800)));
        assert_eq!(s.last_winner, leader);
        assert_eq!(s.last_reward, 800);
        assert_eq!(s.reserve_fees, 200);
        assert_eq!(s.round_fees, 0);
    }

    #[test]
    fn buyback_authority_cannot_trade() {
        let authority = Pubkey::new_from_array([0x5A; 32]);
        let trader = Pubkey::new_from_array([0x6B; 32]);
        assert!(!trade_allowed(&authority, &authority));
        assert!(trade_allowed(&trader, &authority));
    }

    #[test]
    fn buyback_key_must_differ_from_payer_creator_treasury_and_default() {
        let payer = Pubkey::new_from_array([1; 32]);
        let creator = Pubkey::new_from_array([2; 32]);
        let treasury = Pubkey::new_from_array([3; 32]);
        let others = [&payer, &creator, &treasury];
        assert!(buyback_key_is_distinct(&Pubkey::new_from_array([4; 32]), &others));
        assert!(!buyback_key_is_distinct(&payer, &others));
        assert!(!buyback_key_is_distinct(&creator, &others));
        assert!(!buyback_key_is_distinct(&treasury, &others));
        assert!(!buyback_key_is_distinct(&Pubkey::default(), &others));
    }

    #[test]
    fn buyback_key_must_differ_from_every_account_initialize_names() {
        let named: Vec<Pubkey> = (1u8..=9).map(|byte| Pubkey::new_from_array([byte; 32])).collect();
        let refs: Vec<&Pubkey> = named.iter().collect();
        assert!(buyback_key_is_distinct(&Pubkey::new_from_array([0x40; 32]), &refs));
        for key in &named {
            assert!(!buyback_key_is_distinct(key, &refs));
        }
    }

    #[test]
    fn prefunded_vault_is_brought_to_exactly_rent() {
        assert_eq!(prefund_plan(10, 4), Prefund::Refund(6));
        assert_eq!(prefund_plan(4, 4), Prefund::Exact);
        assert_eq!(prefund_plan(1, 4), Prefund::Top(3));
        assert_eq!(prefund_plan(0, 4), Prefund::Top(4));
    }

    // ---- Buyback data and the price guard ----

    #[test]
    fn buyback_data_must_be_exactly_seventeen_bytes() {
        let mut data = vec![4u8];
        data.extend_from_slice(&1_000u64.to_le_bytes());
        data.extend_from_slice(&77u64.to_le_bytes());
        assert_eq!(data.len(), 17);
        assert_eq!(buyback_args(&data), Ok((1_000, 77)));
        // Little-endian: the amount sits at bytes 1..9 and min_burned at 9..17.
        let mut wide = vec![4u8];
        wide.extend_from_slice(&[0x01, 0x02, 0, 0, 0, 0, 0, 0]);
        wide.extend_from_slice(&[0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF, 0xFF]);
        assert_eq!(buyback_args(&wide), Ok((0x0201, u64::MAX)));
        for len in [0usize, 1, 8, 9, 16, 18, 25] {
            assert_eq!(buyback_args(&vec![4u8; len]), Err(ProgramError::InvalidInstructionData), "length {}", len);
        }
    }

    #[test]
    fn process_instruction_rejects_the_old_nine_byte_buyback_data() {
        let mut old = vec![4u8];
        old.extend_from_slice(&1u64.to_le_bytes());
        assert_eq!(process_instruction(&program(), &[], &old), Err(ProgramError::InvalidInstructionData));
        let mut current = old.clone();
        current.extend_from_slice(&0u64.to_le_bytes());
        // The 17-byte form passes the length check and then fails only for want of accounts.
        assert_eq!(process_instruction(&program(), &[], &current), Err(ProgramError::NotEnoughAccountKeys));
        current.push(0);
        assert_eq!(process_instruction(&program(), &[], &current), Err(ProgramError::InvalidInstructionData));
    }

    #[test]
    fn buyback_guard_accepts_a_burn_at_or_above_the_minimum_only() {
        assert!(burn_meets_minimum(100, 100));
        assert!(burn_meets_minimum(101, 100));
        assert!(!burn_meets_minimum(99, 100));
        assert!(burn_meets_minimum(0, 0));
        assert!(burn_meets_minimum(1, 0));
        assert!(burn_meets_minimum(u64::MAX, u64::MAX));
        assert!(!burn_meets_minimum(u64::MAX - 1, u64::MAX));
    }

    #[test]
    fn burn_quote_is_the_floor_of_tokens_times_amount_over_sol_plus_amount() {
        // These vectors pin the formula for the JavaScript and browser quote builders.
        assert_eq!(burn_quote(VIRTUAL_SOL, VIRTUAL_TOKENS, 1_000_000_000), Ok(34_612_903_225_806));
        assert_eq!(burn_quote(VIRTUAL_SOL, VIRTUAL_TOKENS, 1), Ok(35_766));
        assert_eq!(burn_quote(VIRTUAL_SOL, VIRTUAL_TOKENS, 0), Ok(0));
        for (vs, vt, amount) in [(30_000_000_000u64, 1_073_000_000_000_000u64, 123_456_789u64), (31_000_000_000, 1_000_000_000_000_000, 5), (45_000_000_000, 900_000_000_000_000, 3_000_000_000), (u64::MAX / 2, u64::MAX, u64::MAX / 2)] {
            let expected = ((vt as u128) * (amount as u128) / ((vs as u128) + (amount as u128))) as u64;
            assert_eq!(burn_quote(vs, vt, amount), Ok(expected));
            assert!(expected <= vt);
        }
        assert_eq!(burn_quote(u64::MAX, VIRTUAL_TOKENS, 1), Err(err(OVERFLOW)));
    }

    // ---- Payable leaders and the solvency check ----

    #[test]
    fn leader_is_payable_only_for_funded_plain_system_accounts() {
        let other = Pubkey::new_from_array([9; 32]);
        let system = system_program::id();
        assert!(leader_is_payable(1, &system, false));
        assert!(!leader_is_payable(0, &system, false));
        assert!(!leader_is_payable(5_000_000, &system, true));
        assert!(!leader_is_payable(5_000_000, &other, false));
        assert!(!leader_is_payable(5_000_000, &bpf_loader_upgradeable::id(), true));
    }

    #[test]
    fn executable_or_foreign_owned_leader_rolls_round_fees_forward() {
        let leader = Pubkey::new_from_array([7; 32]);
        let loader = bpf_loader_upgradeable::id();
        for (owner, executable) in [(loader, true), (loader, false), (Pubkey::new_from_array([4; 32]), false)] {
            let mut s = round_state(leader, 1_000);
            let mut lamports = 5_000_000u64;
            let mut data: Vec<u8> = Vec::new();
            let info = AccountInfo::new(&leader, false, true, &mut lamports, &mut data, &owner, executable, 0);
            assert_eq!(settle_expired(&mut s, &info, 30), Ok(Some(0)));
            assert_eq!(s.leader, Pubkey::default());
            assert_eq!(s.last_winner, Pubkey::default());
            assert_eq!(s.round_fees, 1_000);
            assert_eq!(s.reserve_fees, 0);
            assert_eq!(s.total_rewards, 0);
            assert_eq!(s.round_id, 1);
        }
    }

    #[test]
    fn solvency_requires_rent_plus_every_tracked_bucket_and_allows_surplus() {
        assert!(vault_is_solvent(110, 10, 50, 30, 20));
        assert!(vault_is_solvent(111, 10, 50, 30, 20));
        assert!(!vault_is_solvent(109, 10, 50, 30, 20));
        assert!(!vault_is_solvent(5, 10, 0, 0, 0));
        assert!(vault_is_solvent(10, 10, 0, 0, 0));
        // The sum must not wrap around.
        assert!(!vault_is_solvent(u64::MAX, 1, u64::MAX, 1, 0));
    }

    // ---- An in-process model of the runtime, enough to run whole instructions on the host ----
    // It models the Clock and Rent sysvars and the three CPIs this program makes: the system transfer, and the SPL token
    // transfer and burn. It also applies the two runtime credit rules the payout paths depend on (an executable account
    // cannot be credited, and a zero-balance account cannot take a rent-paying balance). The real runtime is exercised by
    // the validator suites under tests/. Tests that use it hold RUNTIME_LOCK because the clock is shared.

    use solana_program::{instruction::Instruction, program_option::COption, program_stubs::{set_syscall_stubs, SyscallStubs}};
    use spl_token::state::AccountState;
    use std::sync::{atomic::{AtomicI64, Ordering}, Mutex, MutexGuard, Once};

    static RUNTIME_LOCK: Mutex<()> = Mutex::new(());
    static CLOCK_NOW: AtomicI64 = AtomicI64::new(0);
    static INSTALL_RUNTIME: Once = Once::new();

    fn program() -> Pubkey { Pubkey::new_from_array([3; 32]) }
    fn key(byte: u8) -> Pubkey { Pubkey::new_from_array([byte; 32]) }

    struct TestRuntime;
    impl SyscallStubs for TestRuntime {
        fn sol_log(&self, _message: &str) {}
        fn sol_get_clock_sysvar(&self, var_addr: *mut u8) -> u64 {
            let clock = Clock { unix_timestamp: CLOCK_NOW.load(Ordering::SeqCst), ..Clock::default() };
            unsafe { *(var_addr as *mut Clock) = clock; }
            0
        }
        fn sol_get_rent_sysvar(&self, var_addr: *mut u8) -> u64 {
            unsafe { *(var_addr as *mut Rent) = Rent::default(); }
            0
        }
        fn sol_invoke_signed(&self, instruction: &Instruction, infos: &[AccountInfo], signers: &[&[&[u8]]]) -> ProgramResult {
            model_cpi(instruction, infos, signers)
        }
    }

    fn runtime(now: i64) -> MutexGuard<'static, ()> {
        let guard = RUNTIME_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        INSTALL_RUNTIME.call_once(|| { let _ = set_syscall_stubs(Box::new(TestRuntime)); });
        CLOCK_NOW.store(now, Ordering::SeqCst);
        guard
    }
    fn set_clock(now: i64) { CLOCK_NOW.store(now, Ordering::SeqCst); }

    fn find<'a, 'b>(infos: &'b [AccountInfo<'a>], address: &Pubkey) -> &'b AccountInfo<'a> {
        infos.iter().find(|info| info.key == address).expect("account missing from the CPI account list")
    }

    fn model_cpi(instruction: &Instruction, infos: &[AccountInfo], signers: &[&[&[u8]]]) -> ProgramResult {
        let at = |index: usize| instruction.accounts[index].pubkey;
        // An authority signed the transaction, or is a program address derived from the seeds the program supplied.
        let signed = |info: &AccountInfo| info.is_signer
            || signers.iter().any(|seeds| Pubkey::create_program_address(seeds, &program()).map_or(false, |address| address == *info.key));
        if instruction.program_id == system_program::id() {
            assert_eq!(&instruction.data[0..4], &2u32.to_le_bytes(), "only the system transfer is modelled");
            let lamports = u64::from_le_bytes(instruction.data[4..12].try_into().unwrap());
            let (from, to) = (find(infos, &at(0)), find(infos, &at(1)));
            if !signed(from) || *from.owner != system_program::id() || from.data_len() != 0 { return Err(ProgramError::InvalidArgument); }
            if from.lamports() < lamports { return Err(ProgramError::Custom(1)); }
            **from.try_borrow_mut_lamports()? -= lamports;
            **to.try_borrow_mut_lamports()? += lamports;
            return Ok(());
        }
        assert_eq!(instruction.program_id, spl_token::id(), "only the system and token programs are modelled");
        let amount = u64::from_le_bytes(instruction.data[1..9].try_into().unwrap());
        match instruction.data[0] {
            // Transfer: source, destination, authority.
            3 => {
                let (source, destination, authority) = (find(infos, &at(0)), find(infos, &at(1)), find(infos, &at(2)));
                let mut from = TokenAccount::unpack(&source.try_borrow_data()?)?;
                if from.owner != *authority.key || !signed(authority) { return Err(ProgramError::Custom(4)); }
                if from.amount < amount { return Err(ProgramError::Custom(1)); }
                from.amount -= amount;
                TokenAccount::pack(from, &mut source.try_borrow_mut_data()?)?;
                let mut to = TokenAccount::unpack(&destination.try_borrow_data()?)?;
                to.amount += amount;
                TokenAccount::pack(to, &mut destination.try_borrow_mut_data()?)?;
                Ok(())
            }
            // Burn: token account, mint, authority.
            8 => {
                let (holder, mint, authority) = (find(infos, &at(0)), find(infos, &at(1)), find(infos, &at(2)));
                let mut from = TokenAccount::unpack(&holder.try_borrow_data()?)?;
                if from.owner != *authority.key || !signed(authority) { return Err(ProgramError::Custom(4)); }
                if from.amount < amount { return Err(ProgramError::Custom(1)); }
                from.amount -= amount;
                TokenAccount::pack(from, &mut holder.try_borrow_mut_data()?)?;
                let mut supply = Mint::unpack(&mint.try_borrow_data()?)?;
                supply.supply -= amount;
                Mint::pack(supply, &mut mint.try_borrow_mut_data()?)?;
                Ok(())
            }
            other => panic!("token instruction {} is not modelled", other),
        }
    }

    struct Acct { key: Pubkey, signer: bool, writable: bool, lamports: u64, data: Vec<u8>, owner: Pubkey, executable: bool }
    impl Acct {
        fn new(key: Pubkey, owner: Pubkey, lamports: u64, data: Vec<u8>) -> Self {
            Acct { key, signer: false, writable: true, lamports, data, owner, executable: false }
        }
        fn info(&mut self) -> AccountInfo<'_> {
            AccountInfo::new(&self.key, self.signer, self.writable, &mut self.lamports, &mut self.data, &self.owner, self.executable, 0)
        }
    }
    // A system-owned wallet that signs.
    fn wallet(byte: u8, lamports: u64) -> Acct {
        let mut acct = Acct::new(key(byte), system_program::id(), lamports, Vec::new());
        acct.signer = true;
        acct
    }
    fn token_account_data(mint: &Pubkey, owner: &Pubkey, amount: u64) -> Vec<u8> {
        let mut data = vec![0u8; TokenAccount::LEN];
        TokenAccount::pack(TokenAccount { mint: *mint, owner: *owner, amount, delegate: COption::None, state: AccountState::Initialized,
            is_native: COption::None, delegated_amount: 0, close_authority: COption::None }, &mut data).unwrap();
        data
    }
    fn token_amount(acct: &Acct) -> u64 { TokenAccount::unpack(&acct.data).unwrap().amount }

    // The vault, mint, pool and the two program accounts a market needs.
    struct World { vault: Acct, mint: Acct, pool: Acct, system: Acct, token_program: Acct }
    impl World {
        fn new() -> Self {
            let (vault_key, bump) = Pubkey::find_program_address(&[SEED], &program());
            let mut s = round_state(Pubkey::default(), 0);
            s.creator = key(0x13); s.treasury = key(0x14); s.mint = key(0x11); s.pool = key(0x12);
            s.buyback_authority = key(0x15); s.bump = bump;
            let rent = Rent::default().minimum_balance(STATE_SIZE);
            let mut vault = Acct::new(vault_key, program(), rent, vec![0u8; STATE_SIZE]);
            s.write(&vault.info()).unwrap();
            let mut mint_data = vec![0u8; Mint::LEN];
            Mint::pack(Mint { mint_authority: COption::None, supply: TOTAL_SUPPLY, decimals: 6, is_initialized: true, freeze_authority: COption::None }, &mut mint_data).unwrap();
            let mut system = Acct::new(system_program::id(), Pubkey::default(), 1, Vec::new());
            system.executable = true; system.writable = false;
            let mut token_program = Acct::new(spl_token::id(), Pubkey::default(), 1, Vec::new());
            token_program.executable = true; token_program.writable = false;
            World {
                vault,
                mint: Acct::new(key(0x11), spl_token::id(), 1_461_600, mint_data),
                pool: Acct::new(key(0x12), spl_token::id(), 2_039_280, token_account_data(&key(0x11), &vault_key, TOTAL_SUPPLY)),
                system, token_program,
            }
        }
        fn state(&mut self) -> State { State::read(&self.vault.info(), &program()).unwrap() }
        // Change the state, then top the vault up or down so it again holds exactly rent plus the tracked funds.
        fn edit(&mut self, change: impl FnOnce(&mut State)) {
            let mut s = self.state();
            change(&mut s);
            s.write(&self.vault.info()).unwrap();
            self.vault.lamports = Rent::default().minimum_balance(STATE_SIZE) + s.real_sol + s.round_fees + s.reserve_fees;
        }
        // lamports - rent - tracked: zero for every flow the program drives, positive only for untracked donations.
        fn surplus(&mut self) -> i128 {
            let s = self.state();
            self.vault.lamports as i128 - Rent::default().minimum_balance(STATE_SIZE) as i128 - (s.real_sol + s.round_fees + s.reserve_fees) as i128
        }
        fn mint_supply(&self) -> u64 { Mint::unpack(&self.mint.data).unwrap().supply }
        fn snapshot(&self) -> (u64, Vec<u8>, Vec<u8>, Vec<u8>) {
            (self.vault.lamports, self.vault.data.clone(), self.pool.data.clone(), self.mint.data.clone())
        }
    }

    // A buyer or seller with a wallet and a token account for the market mint.
    struct Trader { wallet: Acct, token: Acct }
    impl Trader {
        fn new(byte: u8, lamports: u64) -> Self {
            let wallet = wallet(byte, lamports);
            let token = Acct::new(key(byte ^ 0x80), spl_token::id(), 2_039_280, token_account_data(&key(0x11), &wallet.key, 0));
            Trader { wallet, token }
        }
    }

    // What the runtime enforces on the account that receives the reward of the old round.
    fn runtime_accepts_credit(before: u64, winner: &Acct) {
        if winner.executable { assert_eq!(winner.lamports, before, "the runtime rejects a lamport change on an executable account"); }
        if before == 0 && winner.lamports != 0 {
            assert!(winner.lamports >= Rent::default().minimum_balance(0), "the runtime rejects a rent-paying credit to a zero-balance account");
        }
    }

    fn trade_tx(w: &mut World, trader: &mut Trader, winner: &mut Acct, tag: u8, amount: u64, min_out: u64) -> ProgramResult {
        let mut data = vec![tag];
        data.extend_from_slice(&amount.to_le_bytes());
        data.extend_from_slice(&min_out.to_le_bytes());
        let before = winner.lamports;
        let result = {
            let accounts = [trader.wallet.info(), w.vault.info(), w.mint.info(), w.pool.info(), trader.token.info(), winner.info(), w.system.info(), w.token_program.info()];
            process_instruction(&program(), &accounts, &data)
        };
        if result.is_ok() { runtime_accepts_credit(before, winner); }
        result
    }
    fn settle_tx(w: &mut World, winner: &mut Acct) -> ProgramResult {
        let before = winner.lamports;
        let result = {
            let accounts = [w.vault.info(), winner.info()];
            process_instruction(&program(), &accounts, &[3])
        };
        if result.is_ok() { runtime_accepts_credit(before, winner); }
        result
    }
    fn buyback_tx(w: &mut World, authority: &mut Acct, winner: &mut Acct, amount: u64, min_burned: u64) -> ProgramResult {
        let mut data = vec![4u8];
        data.extend_from_slice(&amount.to_le_bytes());
        data.extend_from_slice(&min_burned.to_le_bytes());
        let before = winner.lamports;
        let result = {
            let accounts = [authority.info(), w.vault.info(), w.mint.info(), w.pool.info(), winner.info(), w.token_program.info()];
            process_instruction(&program(), &accounts, &data)
        };
        if result.is_ok() { runtime_accepts_credit(before, winner); }
        result
    }

    #[test]
    fn full_lifecycle_keeps_the_vault_at_rent_plus_tracked_funds() {
        let _runtime = runtime(5);
        let mut w = World::new();
        let mut creator = wallet(0x13, 1_000_000_000);
        let mut authority = wallet(0x15, 1_000_000_000);
        let mut a = Trader::new(0xA1, 10_000_000_000);
        let mut b = Trader::new(0xA2, 10_000_000_000);
        assert_eq!(w.surplus(), 0);

        // A buys the minimum at t=5 and leads. No leader existed, so the winner account is the creator.
        trade_tx(&mut w, &mut a, &mut creator, 1, 50_000_000, 1).unwrap();
        assert_eq!(w.surplus(), 0);
        let s = w.state();
        let a_tokens = calc(VIRTUAL_TOKENS, 49_850_000, VIRTUAL_SOL + 49_850_000).unwrap();
        assert_eq!((s.leader, s.round_fees, s.real_sol), (a.wallet.key, 150_000, 49_850_000));
        assert_eq!(token_amount(&a.token), a_tokens);
        assert_eq!(token_amount(&w.pool), TOTAL_SUPPLY - a_tokens);

        // The round ended at t=30. B's buy settles it: A is paid 80% of 150,000 and the other 20% joins the reserve.
        set_clock(36);
        let a_before = a.wallet.lamports;
        trade_tx(&mut w, &mut b, &mut a.wallet, 1, 50_000_000, 1).unwrap();
        assert_eq!(a.wallet.lamports, a_before + 120_000);
        let s = w.state();
        assert_eq!((s.leader, s.reserve_fees, s.total_rewards, s.round_id, s.round_start), (b.wallet.key, 30_000, 120_000, 1, 30));
        assert_eq!(w.surplus(), 0);

        // A sells everything back in the same round.
        let tokens = token_amount(&a.token);
        trade_tx(&mut w, &mut a, &mut b.wallet, 2, tokens, 1).unwrap();
        assert_eq!(token_amount(&a.token), 0);
        assert_eq!(w.surplus(), 0);

        // The authority buys back the whole reserve with the exact guard.
        let s = w.state();
        let burned = burn_quote(s.virtual_sol, s.virtual_tokens, s.reserve_fees).unwrap();
        let (supply, pool) = (w.mint_supply(), token_amount(&w.pool));
        buyback_tx(&mut w, &mut authority, &mut b.wallet, s.reserve_fees, burned).unwrap();
        let after = w.state();
        assert_eq!((after.reserve_fees, after.total_burned), (0, burned));
        assert_eq!((after.real_sol, after.virtual_sol), (s.real_sol + s.reserve_fees, s.virtual_sol + s.reserve_fees));
        assert_eq!((w.mint_supply(), token_amount(&w.pool)), (supply - burned, pool - burned));
        assert_eq!(w.surplus(), 0);

        // The next boundary: a plain settle pays B 80% of the fees since, and a second settle is refused.
        set_clock(70);
        let (b_before, fees) = (b.wallet.lamports, w.state().round_fees);
        settle_tx(&mut w, &mut b.wallet).unwrap();
        assert_eq!(b.wallet.lamports, b_before + fees * 80 / 100);
        assert_eq!(w.surplus(), 0);
        assert_eq!(settle_tx(&mut w, &mut b.wallet), Err(err(ROUND_ACTIVE)));
    }

    #[test]
    fn buyback_guard_blocks_a_burn_made_cheaper_by_a_sandwiching_buy() {
        let _runtime = runtime(5);
        let mut w = World::new();
        let mut creator = wallet(0x13, 1_000_000_000);
        let mut authority = wallet(0x15, 1_000_000_000);
        let mut trader = Trader::new(0xA1, 20_000_000_000);
        w.edit(|s| s.reserve_fees = 2_000_000_000);
        let amount = 1_000_000_000;
        let s = w.state();
        let quoted = burn_quote(s.virtual_sol, s.virtual_tokens, amount).unwrap();

        // The trader buys 5 SOL ahead of the buyback and lifts the price.
        trade_tx(&mut w, &mut trader, &mut creator, 1, 5_000_000_000, 1).unwrap();
        let s = w.state();
        let cheaper = burn_quote(s.virtual_sol, s.virtual_tokens, amount).unwrap();
        assert!(cheaper < quoted);

        // The stale minimum fails with SLIPPAGE (6) before any effect, and so does an impossible one.
        let snapshot = w.snapshot();
        assert_eq!(buyback_tx(&mut w, &mut authority, &mut creator, amount, quoted), Err(err(SLIPPAGE)));
        assert_eq!(buyback_tx(&mut w, &mut authority, &mut creator, amount, cheaper + 1), Err(err(SLIPPAGE)));
        assert_eq!(buyback_tx(&mut w, &mut authority, &mut creator, amount, u64::MAX), Err(err(SLIPPAGE)));
        assert_eq!(w.snapshot(), snapshot);

        // A minimum at the current burn passes, and burns exactly that much.
        let supply = w.mint_supply();
        buyback_tx(&mut w, &mut authority, &mut creator, amount, cheaper).unwrap();
        assert_eq!(supply - w.mint_supply(), cheaper);
        assert_eq!(w.surplus(), 0);

        // A minimum of zero means no guard.
        let supply = w.mint_supply();
        buyback_tx(&mut w, &mut authority, &mut creator, amount, 0).unwrap();
        assert!(w.mint_supply() < supply);
        assert_eq!(w.state().reserve_fees, 0);
        assert_eq!(w.surplus(), 0);
    }

    #[test]
    fn buyback_checks_signer_authority_amount_and_pool_inventory() {
        let _runtime = runtime(5);
        let mut w = World::new();
        let mut creator = wallet(0x13, 1_000_000_000);
        let mut authority = wallet(0x15, 1_000_000_000);
        let mut impostor = wallet(0x16, 1_000_000_000);
        w.edit(|s| s.reserve_fees = 1_000_000_000);
        assert_eq!(buyback_tx(&mut w, &mut impostor, &mut creator, 1_000_000_000, 0), Err(err(UNAUTHORIZED)));
        authority.signer = false;
        assert_eq!(buyback_tx(&mut w, &mut authority, &mut creator, 1_000_000_000, 0), Err(ProgramError::MissingRequiredSignature));
        authority.signer = true;
        assert_eq!(buyback_tx(&mut w, &mut authority, &mut creator, 0, 0), Err(err(BAD_AMOUNT)));
        assert_eq!(buyback_tx(&mut w, &mut authority, &mut creator, 1_000_000_001, 0), Err(err(BAD_AMOUNT)));
        // An amount whose burn rounds to zero tokens is refused as a bad amount, whatever the minimum.
        w.edit(|s| { s.virtual_sol = u64::MAX / 2; s.reserve_fees = 1; });
        assert_eq!(buyback_tx(&mut w, &mut authority, &mut creator, 1, 0), Err(err(BAD_AMOUNT)));
        // A pool that holds fewer tokens than the burn needs fails cleanly instead of inside the token program.
        w.edit(|s| { s.virtual_sol = VIRTUAL_SOL; s.reserve_fees = 1_000_000_000; });
        let mut pool = TokenAccount::unpack(&w.pool.data).unwrap();
        pool.amount = 10;
        TokenAccount::pack(pool, &mut w.pool.data).unwrap();
        assert_eq!(buyback_tx(&mut w, &mut authority, &mut creator, 1_000_000_000, 0), Err(err(LOW_LIQUIDITY)));
    }

    #[test]
    fn the_buyback_authority_cannot_trade_in_the_whole_program() {
        let _runtime = runtime(5);
        let mut w = World::new();
        let mut creator = wallet(0x13, 1_000_000_000);
        let mut authority = Trader::new(0x15, 10_000_000_000);
        assert_eq!(trade_tx(&mut w, &mut authority, &mut creator, 1, 50_000_000, 1), Err(err(UNAUTHORIZED)));
        assert_eq!(w.state().leader, Pubkey::default());
    }

    #[test]
    fn a_leader_that_turns_into_a_program_or_changes_owner_cannot_freeze_the_market() {
        let _runtime = runtime(31);
        for (owner, executable) in [(bpf_loader_upgradeable::id(), true), (bpf_loader_upgradeable::id(), false), (key(0x44), false)] {
            set_clock(31);
            let mut w = World::new();
            let mut leader = Acct::new(key(0xA9), owner, 5_000_000_000, vec![0u8; 36]);
            leader.executable = executable;
            w.edit(|s| { s.leader = key(0xA9); s.round_fees = 1_000_000; s.total_fees = 1_000_000; });
            let mut b = Trader::new(0xA2, 10_000_000_000);

            // A permissionless settlement succeeds, pays nobody, and carries the whole pot into the next round.
            settle_tx(&mut w, &mut leader).unwrap();
            assert_eq!(leader.lamports, 5_000_000_000);
            let s = w.state();
            assert_eq!((s.leader, s.round_fees, s.reserve_fees, s.total_rewards, s.last_reward), (Pubkey::default(), 1_000_000, 0, 0, 0));
            assert_eq!((s.round_id, s.round_start, s.last_winner), (1, 30, Pubkey::default()));
            assert_eq!(w.surplus(), 0);

            // The same leader at the next boundary does not block a trade or a sell either.
            w.edit(|s| s.leader = key(0xA9));
            set_clock(61);
            trade_tx(&mut w, &mut b, &mut leader, 1, 50_000_000, 1).unwrap();
            let s = w.state();
            assert_eq!((s.leader, s.round_fees, s.total_rewards), (b.wallet.key, 1_000_000 + 150_000, 0));
            assert_eq!(w.surplus(), 0);
            w.edit(|s| s.leader = key(0xA9));
            set_clock(91);
            let tokens = token_amount(&b.token);
            trade_tx(&mut w, &mut b, &mut leader, 2, tokens, 1).unwrap();
            assert_eq!(leader.lamports, 5_000_000_000);
            assert_eq!(w.surplus(), 0);
        }
    }

    #[test]
    fn a_wrong_winner_account_is_refused_only_when_the_round_has_ended() {
        let _runtime = runtime(10);
        let mut w = World::new();
        let mut creator = wallet(0x13, 1_000_000_000);
        let mut a = Trader::new(0xA1, 10_000_000_000);
        let mut other = wallet(0xA5, 1_000_000_000);
        w.edit(|s| { s.leader = a.wallet.key; s.round_fees = 1_000_000; s.total_fees = 1_000_000; });
        // Mid-round the winner account is not used. After the boundary it must be the leader.
        trade_tx(&mut w, &mut a, &mut creator, 1, 10_000_000, 1).unwrap();
        set_clock(40);
        let snapshot = w.snapshot();
        assert_eq!(settle_tx(&mut w, &mut other), Err(err(BAD_ACCOUNT)));
        assert_eq!(settle_tx(&mut w, &mut creator), Err(err(BAD_ACCOUNT)));
        assert_eq!(w.snapshot(), snapshot);
        let before = a.wallet.lamports;
        settle_tx(&mut w, &mut a.wallet).unwrap();
        assert_eq!(a.wallet.lamports, before + (1_000_000 + 30_000) * 80 / 100);
        assert_eq!(w.surplus(), 0);
    }

    #[test]
    fn an_instruction_fails_when_the_vault_is_short_of_tracked_funds_but_donations_are_harmless() {
        let _runtime = runtime(5);
        let mut creator = wallet(0x13, 1_000_000_000);

        // One lamport short: a buy cannot paper over it, because the buy adds exactly what it tracks.
        // (The model keeps the partial effects of a failed call; the real runtime reverts them. A fresh market is used per case.)
        let mut w = World::new();
        let mut a = Trader::new(0xA1, 10_000_000_000);
        w.edit(|s| s.reserve_fees = 5_000);
        w.vault.lamports -= 1;
        assert_eq!(trade_tx(&mut w, &mut a, &mut creator, 1, 1_000_000, 1), Err(err(BAD_STATE)));

        // Untracked SOL sent to the vault stays in it, is never paid out, and does not block anything.
        let mut w = World::new();
        let mut a = Trader::new(0xA1, 10_000_000_000);
        w.edit(|s| s.reserve_fees = 5_000);
        w.vault.lamports += 777;
        trade_tx(&mut w, &mut a, &mut creator, 1, 1_000_000, 1).unwrap();
        assert_eq!(w.surplus(), 777);
        let tokens = token_amount(&a.token);
        trade_tx(&mut w, &mut a, &mut creator, 2, tokens, 1).unwrap();
        assert_eq!(w.surplus(), 777);
    }
}
