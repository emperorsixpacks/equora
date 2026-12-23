//! One owner, one token, one bounded delegate. The vault holds only its owner's already-disbursed
//! USDC. It lends nothing, has no admin and cannot be upgraded.
//!
//! All state lives in instance storage, so it is archived and restored as one unit: an archived vault
//! cannot be invoked, and restoring it brings back the same policy and spent counter.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, Env, Vec,
};

#[cfg(test)]
mod test;

pub const MAX_RECIPIENTS: u32 = 10;
pub const MIN_PERIOD_SECS: u64 = 60;
pub const MAX_PERIOD_SECS: u64 = 31 * 24 * 60 * 60;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 90 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    InvalidPolicy = 2,
    NoPolicy = 3,
    Paused = 4,
    Expired = 5,
    RecipientNotAllowed = 6,
    OverPerTxLimit = 7,
    OverPeriodLimit = 8,
    InsufficientBalance = 9,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    pub delegate: Address,
    pub per_tx: i128,
    pub per_period: i128,
    pub period_secs: u64,
    /// The policy is valid strictly before this ledger timestamp.
    pub expires_at: u64,
    pub recipients: Vec<Address>,
}

/// The current fixed window `[start, start + len)` and what the delegate has spent in it.
/// Kept apart from the policy so that editing or revoking a policy never resets it.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Usage {
    pub start: u64,
    pub len: u64,
    pub spent: i128,
}

#[contracttype]
enum Key {
    Owner,
    Token,
    Policy,
    Usage,
    Paused,
}

#[contractevent]
pub struct Deposit {
    pub amount: i128,
}

#[contractevent]
pub struct Withdrawal {
    pub amount: i128,
}

#[contractevent]
pub struct PolicyChanged {
    pub policy: Policy,
}

#[contractevent]
pub struct PolicyRevoked {}

#[contractevent]
pub struct PauseChanged {
    pub paused: bool,
}

#[contractevent]
pub struct Payment {
    #[topic]
    pub recipient: Address,
    pub amount: i128,
    pub spent_in_period: i128,
}

#[contract]
pub struct SpendingVault;

#[contractimpl]
impl SpendingVault {
    /// Runs once, atomically with deployment. The deployer must verify `token` is the intended USDC
    /// contract; `get_token` exposes it for that check.
    pub fn __constructor(env: Env, owner: Address, token: Address) {
        env.storage().instance().set(&Key::Owner, &owner);
        env.storage().instance().set(&Key::Token, &token);
        bump(&env);
    }

    pub fn deposit(env: Env, amount: i128) {
        let owner = owner_auth(&env);
        positive(&env, amount);
        token_client(&env).transfer(&owner, &env.current_contract_address(), &amount);
        bump(&env);
        Deposit { amount }.publish(&env);
    }

    /// Always available to the owner, whatever the policy or pause state. Pays only the owner.
    pub fn owner_withdraw(env: Env, amount: i128) {
        let owner = owner_auth(&env);
        positive(&env, amount);
        if amount > Self::get_balance(env.clone()) {
            panic_with_error!(&env, Error::InsufficientBalance);
        }
        token_client(&env).transfer(&env.current_contract_address(), &owner, &amount);
        bump(&env);
        Withdrawal { amount }.publish(&env);
    }

    pub fn set_policy(
        env: Env,
        delegate: Address,
        per_tx: i128,
        per_period: i128,
        period_secs: u64,
        expires_at: u64,
        recipients: Vec<Address>,
    ) {
        owner_auth(&env);
        let this = env.current_contract_address();
        if per_tx <= 0
            || per_period < per_tx
            || !(MIN_PERIOD_SECS..=MAX_PERIOD_SECS).contains(&period_secs)
            || expires_at <= env.ledger().timestamp()
            || recipients.is_empty()
            || recipients.len() > MAX_RECIPIENTS
            || recipients.contains(&this)
        {
            panic_with_error!(&env, Error::InvalidPolicy);
        }
        let policy = Policy { delegate, per_tx, per_period, period_secs, expires_at, recipients };
        env.storage().instance().set(&Key::Policy, &policy);
        bump(&env);
        PolicyChanged { policy }.publish(&env);
    }

    pub fn revoke_policy(env: Env) {
        owner_auth(&env);
        env.storage().instance().remove(&Key::Policy);
        bump(&env);
        PolicyRevoked {}.publish(&env);
    }

    /// Freezes the delegate only. It survives policy changes until the owner lifts it.
    pub fn set_delegate_paused(env: Env, paused: bool) {
        owner_auth(&env);
        env.storage().instance().set(&Key::Paused, &paused);
        bump(&env);
        PauseChanged { paused }.publish(&env);
    }

    /// Fixed windows: a delegate can spend the full quota just before a boundary and again just after.
    pub fn delegate_pay(env: Env, recipient: Address, amount: i128) {
        let policy = Self::get_policy(env.clone())
            .unwrap_or_else(|| panic_with_error!(&env, Error::NoPolicy));
        policy.delegate.require_auth();
        if Self::is_paused(env.clone()) {
            panic_with_error!(&env, Error::Paused);
        }
        let now = env.ledger().timestamp();
        if now >= policy.expires_at {
            panic_with_error!(&env, Error::Expired);
        }
        if !policy.recipients.contains(&recipient) {
            panic_with_error!(&env, Error::RecipientNotAllowed);
        }
        positive(&env, amount);
        if amount > policy.per_tx {
            panic_with_error!(&env, Error::OverPerTxLimit);
        }
        let mut usage = current_usage(&env, policy.period_secs);
        let spent = usage
            .spent
            .checked_add(amount)
            .filter(|total| *total <= policy.per_period)
            .unwrap_or_else(|| panic_with_error!(&env, Error::OverPeriodLimit));
        if amount > Self::get_balance(env.clone()) {
            panic_with_error!(&env, Error::InsufficientBalance);
        }
        usage.spent = spent;
        env.storage().instance().set(&Key::Usage, &usage);
        bump(&env);
        // A failed transfer aborts the whole invocation, including the counter update above.
        token_client(&env).transfer(&env.current_contract_address(), &recipient, &amount);
        Payment { recipient, amount, spent_in_period: spent }.publish(&env);
    }

    pub fn get_owner(env: Env) -> Address {
        env.storage().instance().get(&Key::Owner).unwrap()
    }

    pub fn get_token(env: Env) -> Address {
        env.storage().instance().get(&Key::Token).unwrap()
    }

    pub fn get_policy(env: Env) -> Option<Policy> {
        env.storage().instance().get(&Key::Policy)
    }

    pub fn is_paused(env: Env) -> bool {
        env.storage().instance().get(&Key::Paused).unwrap_or(false)
    }

    /// The token contract is the only record of the balance, so direct transfers are recoverable.
    pub fn get_balance(env: Env) -> i128 {
        token_client(&env).balance(&env.current_contract_address())
    }

    /// What the delegate has spent in the window containing the current time.
    pub fn get_spent(env: Env) -> i128 {
        match Self::get_policy(env.clone()) {
            Some(p) => current_usage(&env, p.period_secs).spent,
            None => env
                .storage()
                .instance()
                .get::<_, Usage>(&Key::Usage)
                .filter(|u| env.ledger().timestamp() < u.start.saturating_add(u.len))
                .map_or(0, |u| u.spent),
        }
    }
}

/// An unfinished window is kept as is, even if the policy's period has since changed. Once it ends,
/// the next windows are laid end to end from that boundary using the current period.
fn current_usage(env: &Env, period_secs: u64) -> Usage {
    let now = env.ledger().timestamp();
    match env.storage().instance().get::<_, Usage>(&Key::Usage) {
        None => Usage { start: now, len: period_secs, spent: 0 },
        Some(u) => {
            let end = u.start.saturating_add(u.len);
            if now < end {
                u
            } else {
                let start = end + (now - end) / period_secs * period_secs;
                Usage { start, len: period_secs, spent: 0 }
            }
        }
    }
}

fn owner_auth(env: &Env) -> Address {
    let owner = SpendingVault::get_owner(env.clone());
    owner.require_auth();
    owner
}

fn token_client(env: &Env) -> token::Client<'_> {
    token::Client::new(env, &SpendingVault::get_token(env.clone()))
}

fn positive(env: &Env, amount: i128) {
    if amount <= 0 {
        panic_with_error!(env, Error::InvalidAmount);
    }
}

fn bump(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}
