//! Equora credit account: one owner, one USDC token, any number of bounded agent grants.
//!
//! The account holds only its owner's USDC; the token contract's balance is the only record of it.
//! The owner deposits, pays and withdraws at will. Each grant lets one delegate key pay only the
//! grant's approved recipients, within a per-payment cap, a cap per fixed window, an optional
//! lifetime cap and an expiry; an optional account-wide window cap and an owner-protected balance
//! floor apply across all grants. Every delegated payment names the grant and account revisions and
//! the grant's next sequence, and the delegate's signature covers all of it, so a stale, replayed or
//! altered payment cannot execute. There is no admin, no upgrade path and no way for a delegate to
//! change policy or move funds anywhere but an approved recipient.
//!
//! Owner, token and account policy live in instance storage; each grant and its counters live in
//! their own persistent entries. Archived entries cannot be read until restored, so a missing grant
//! or counter fails the call instead of reading as zero.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, BytesN, Env, Vec,
};

#[cfg(test)]
mod test;

pub const MAX_RECIPIENTS: u32 = 10;
pub const MAX_ACTIVE_GRANTS: u32 = 10;
pub const MIN_PERIOD_SECS: u64 = 60;
pub const MAX_PERIOD_SECS: u64 = 31 * 24 * 60 * 60;
/// A grant may not be valid for more than a year from when it is created or edited.
pub const MAX_GRANT_SECS: u64 = 366 * 24 * 60 * 60;

const DAY_IN_LEDGERS: u32 = 17_280;
const TTL_THRESHOLD: u32 = 30 * DAY_IN_LEDGERS;
const TTL_EXTEND_TO: u32 = 120 * DAY_IN_LEDGERS;

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq)]
#[repr(u32)]
pub enum Error {
    InvalidAmount = 1,
    InvalidPolicy = 2,
    AccountPaused = 3,
    GrantNotFound = 4,
    GrantRevoked = 5,
    GrantNotYetValid = 6,
    GrantExpired = 7,
    StalePolicy = 8,
    StaleSequence = 9,
    RequestExpired = 10,
    RecipientNotAllowed = 11,
    PerPaymentLimit = 12,
    PeriodLimit = 13,
    LifetimeLimit = 14,
    AccountPeriodLimit = 15,
    ProtectedBalance = 16,
    InsufficientFunds = 17,
    TooManyGrants = 18,
    Overflow = 19,
    ArchivedState = 20,
}

/// Account-wide controls. Changing any of them raises `revision`, which invalidates every delegated
/// payment signed against the old revision.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountPolicy {
    pub revision: u32,
    /// Stops every delegate. Owner payments and withdrawals are unaffected.
    pub paused: bool,
    /// Delegated payments may never take the balance below this.
    pub floor: i128,
    /// Total all delegates may spend per account window; `None` leaves only the per-grant caps.
    pub window_cap: Option<i128>,
    /// Fixed account windows `[anchor + k*period, anchor + (k+1)*period)`. Immutable.
    pub period_secs: u64,
    pub anchor: u64,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum GrantStatus {
    Active,
    Revoked,
}

/// What the owner may change on a live grant. Delegate, period and start are fixed for life.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GrantTerms {
    pub max_per_payment: i128,
    pub period_cap: i128,
    pub lifetime_cap: Option<i128>,
    /// The grant is valid strictly before this ledger timestamp.
    pub valid_until: u64,
    pub recipients: Vec<Address>,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Grant {
    pub delegate: Address,
    pub status: GrantStatus,
    pub revision: u32,
    /// Windows are anchored here; the grant is valid from this ledger timestamp.
    pub valid_from: u64,
    pub period_secs: u64,
    pub terms: GrantTerms,
}

/// Spend in one window. Never reset by a policy edit: only by the window passing.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Window {
    pub index: u64,
    pub spent: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GrantCounter {
    pub window: Window,
    pub lifetime_spent: i128,
    /// The sequence the next delegated payment must carry. Only ever increases.
    pub next_sequence: u64,
}

/// A read-only summary for the app; the contract's own checks always run again on payment.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct AccountView {
    pub owner: Address,
    pub token: Address,
    pub policy: AccountPolicy,
    pub balance: i128,
    /// What delegates could spend now, ignoring caps: balance above the floor.
    pub spendable: i128,
    pub window_spent: i128,
    pub window_ends_at: u64,
    pub next_grant_id: u32,
    pub active_grants: u32,
    pub ledger_time: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GrantView {
    pub grant: Grant,
    pub window_spent: i128,
    pub window_ends_at: u64,
    pub lifetime_spent: i128,
    pub next_sequence: u64,
    pub ledger_time: u64,
}

#[contracttype]
enum Key {
    Owner,
    Token,
    Policy,
    NextGrantId,
    ActiveGrants,
    AccountWindow,
    Grant(u32),
    Counter(u32),
}

#[contractevent]
pub struct Deposit {
    #[topic]
    pub from: Address,
    pub amount: i128,
    pub funding_ref: BytesN<32>,
}

#[contractevent]
pub struct OwnerPayment {
    #[topic]
    pub recipient: Address,
    pub amount: i128,
    pub payment_ref: BytesN<32>,
}

#[contractevent]
pub struct Withdrawal {
    pub amount: i128,
}

#[contractevent]
pub struct PolicyChanged {
    pub policy: AccountPolicy,
}

#[contractevent]
pub struct GrantChanged {
    #[topic]
    pub grant_id: u32,
    pub grant: Grant,
}

#[contractevent]
pub struct DelegatePayment {
    #[topic]
    pub grant_id: u32,
    #[topic]
    pub recipient: Address,
    pub amount: i128,
    pub sequence: u64,
    pub request_id: BytesN<32>,
    pub grant_revision: u32,
    pub account_revision: u32,
    pub grant_window_spent: i128,
    pub grant_lifetime_spent: i128,
    pub account_window_spent: i128,
}

#[contract]
pub struct CreditAccount;

#[contractimpl]
impl CreditAccount {
    /// Runs once, atomically with deployment, and needs the owner's signature, so nobody can claim
    /// an account for someone else. The deployer must check `token` is the network's native USDC.
    pub fn __constructor(env: Env, owner: Address, token: Address, period_secs: u64, window_cap: Option<i128>, floor: i128) {
        owner.require_auth();
        if !(MIN_PERIOD_SECS..=MAX_PERIOD_SECS).contains(&period_secs) || floor < 0 || window_cap.is_some_and(|c| c < 0) {
            panic_with_error!(&env, Error::InvalidPolicy);
        }
        let s = env.storage().instance();
        s.set(&Key::Owner, &owner);
        s.set(&Key::Token, &token);
        s.set(&Key::Policy, &AccountPolicy { revision: 1, paused: false, floor, window_cap, period_secs, anchor: env.ledger().timestamp() });
        s.set(&Key::NextGrantId, &1u32);
        s.set(&Key::ActiveGrants, &0u32);
        s.set(&Key::AccountWindow, &Window { index: 0, spent: 0 });
        bump_instance(&env);
    }

    // ----- Owner and funding -----

    /// Anyone may fund the account from their own balance. `funding_ref` only correlates the deposit
    /// with an app workflow; it proves nothing about where the money came from.
    pub fn deposit(env: Env, from: Address, amount: i128, funding_ref: BytesN<32>) {
        from.require_auth();
        positive(&env, amount);
        token_client(&env).transfer(&from, &env.current_contract_address(), &amount);
        bump_instance(&env);
        Deposit { from, amount, funding_ref }.publish(&env);
    }

    /// A payment the owner reviewed and signed. It does not use any grant's budget.
    pub fn owner_pay(env: Env, recipient: Address, amount: i128, payment_ref: BytesN<32>) {
        owner_auth(&env);
        positive(&env, amount);
        if recipient == env.current_contract_address() {
            panic_with_error!(&env, Error::InvalidPolicy);
        }
        if amount > Self::get_balance(env.clone()) {
            panic_with_error!(&env, Error::InsufficientFunds);
        }
        token_client(&env).transfer(&env.current_contract_address(), &recipient, &amount);
        bump_instance(&env);
        OwnerPayment { recipient, amount, payment_ref }.publish(&env);
    }

    /// Always open to the owner, paused or not, whatever the grants. Pays only the owner.
    pub fn owner_withdraw(env: Env, amount: i128) {
        let owner = owner_auth(&env);
        positive(&env, amount);
        if amount > Self::get_balance(env.clone()) {
            panic_with_error!(&env, Error::InsufficientFunds);
        }
        token_client(&env).transfer(&env.current_contract_address(), &owner, &amount);
        bump_instance(&env);
        Withdrawal { amount }.publish(&env);
    }

    pub fn set_account_policy(env: Env, expected_revision: u32, paused: bool, floor: i128, window_cap: Option<i128>) {
        owner_auth(&env);
        let mut policy = Self::get_policy(env.clone());
        if policy.revision != expected_revision {
            panic_with_error!(&env, Error::StalePolicy);
        }
        if floor < 0 || window_cap.is_some_and(|c| c < 0) {
            panic_with_error!(&env, Error::InvalidPolicy);
        }
        policy.revision = next_revision(&env, policy.revision);
        policy.paused = paused;
        policy.floor = floor;
        policy.window_cap = window_cap;
        env.storage().instance().set(&Key::Policy, &policy);
        bump_instance(&env);
        PolicyChanged { policy }.publish(&env);
    }

    // ----- Grants -----

    /// Returns the new grant's id. Ids are never reused.
    pub fn create_grant(env: Env, delegate: Address, period_secs: u64, valid_from: u64, terms: GrantTerms) -> u32 {
        let owner = owner_auth(&env);
        let this = env.current_contract_address();
        if delegate == owner || delegate == this || !(MIN_PERIOD_SECS..=MAX_PERIOD_SECS).contains(&period_secs) || valid_from >= terms.valid_until {
            panic_with_error!(&env, Error::InvalidPolicy);
        }
        check_terms(&env, &terms);
        let s = env.storage().instance();
        let active: u32 = s.get(&Key::ActiveGrants).unwrap();
        if active >= MAX_ACTIVE_GRANTS {
            panic_with_error!(&env, Error::TooManyGrants);
        }
        let id: u32 = s.get(&Key::NextGrantId).unwrap();
        s.set(&Key::NextGrantId, &id.checked_add(1).unwrap_or_else(|| panic_with_error!(&env, Error::Overflow)));
        s.set(&Key::ActiveGrants, &(active + 1));
        let grant = Grant { delegate, status: GrantStatus::Active, revision: 1, valid_from, period_secs, terms };
        put_grant(&env, id, &grant);
        put_counter(&env, id, &GrantCounter { window: Window { index: 0, spent: 0 }, lifetime_spent: 0, next_sequence: 1 });
        bump_instance(&env);
        GrantChanged { grant_id: id, grant }.publish(&env);
        id
    }

    /// Changes caps, recipients or expiry. Spend already counted stays counted; tightening a cap
    /// below it simply leaves nothing to spend until the window passes.
    pub fn update_grant(env: Env, grant_id: u32, expected_revision: u32, terms: GrantTerms) {
        owner_auth(&env);
        let mut grant = active_grant(&env, grant_id, expected_revision);
        if grant.valid_from >= terms.valid_until {
            panic_with_error!(&env, Error::InvalidPolicy);
        }
        check_terms(&env, &terms);
        grant.terms = terms;
        grant.revision = next_revision(&env, grant.revision);
        put_grant(&env, grant_id, &grant);
        bump_instance(&env);
        GrantChanged { grant_id, grant }.publish(&env);
    }

    /// Permanent. A revoked grant's id, counters and sequence stay on record and never come back.
    pub fn revoke_grant(env: Env, grant_id: u32, expected_revision: u32) {
        owner_auth(&env);
        let mut grant = active_grant(&env, grant_id, expected_revision);
        grant.status = GrantStatus::Revoked;
        grant.revision = next_revision(&env, grant.revision);
        put_grant(&env, grant_id, &grant);
        let s = env.storage().instance();
        let active: u32 = s.get(&Key::ActiveGrants).unwrap();
        s.set(&Key::ActiveGrants, &active.saturating_sub(1));
        bump_instance(&env);
        GrantChanged { grant_id, grant }.publish(&env);
    }

    // ----- Delegated payments -----

    /// The same checks `delegate_pay` runs, without the delegate's signature or any effect. Returns
    /// 0 if the payment would pass now, else the `Error` code. Not a promise: state can change.
    #[allow(clippy::too_many_arguments)]
    pub fn preview_payment(env: Env, grant_id: u32, grant_revision: u32, account_revision: u32, sequence: u64, recipient: Address, amount: i128, request_expires_at: u64) -> u32 {
        match check_payment(&env, grant_id, grant_revision, account_revision, sequence, &recipient, amount, request_expires_at) {
            Ok(_) => 0,
            Err(e) => e as u32,
        }
    }

    /// Signed by the grant's delegate. The signature covers every argument, so the amount,
    /// recipient, sequence and revisions cannot be changed after signing. Counters are updated and
    /// the token moved in the same invocation: if the transfer fails, nothing is recorded.
    #[allow(clippy::too_many_arguments)]
    pub fn delegate_pay(env: Env, grant_id: u32, grant_revision: u32, account_revision: u32, sequence: u64, request_id: BytesN<32>, recipient: Address, amount: i128, request_expires_at: u64) {
        let grant = get_grant_entry(&env, grant_id).unwrap_or_else(|| panic_with_error!(&env, Error::GrantNotFound));
        grant.delegate.require_auth();
        let checked = check_payment(&env, grant_id, grant_revision, account_revision, sequence, &recipient, amount, request_expires_at)
            .unwrap_or_else(|e| panic_with_error!(&env, e));
        let (mut counter, mut account_window) = (checked.counter, checked.account_window);
        counter.window.spent = checked.grant_window_spent;
        counter.lifetime_spent = checked.lifetime_spent;
        counter.next_sequence = sequence + 1;
        account_window.spent = checked.account_window_spent;
        put_counter(&env, grant_id, &counter);
        env.storage().instance().set(&Key::AccountWindow, &account_window);
        bump_instance(&env);
        token_client(&env).transfer(&env.current_contract_address(), &recipient, &amount);
        DelegatePayment {
            grant_id,
            recipient,
            amount,
            sequence,
            request_id,
            grant_revision,
            account_revision,
            grant_window_spent: counter.window.spent,
            grant_lifetime_spent: counter.lifetime_spent,
            account_window_spent: account_window.spent,
        }
        .publish(&env);
    }

    // ----- Reads -----

    pub fn get_owner(env: Env) -> Address {
        env.storage().instance().get(&Key::Owner).unwrap()
    }

    pub fn get_token(env: Env) -> Address {
        env.storage().instance().get(&Key::Token).unwrap()
    }

    pub fn get_policy(env: Env) -> AccountPolicy {
        env.storage().instance().get(&Key::Policy).unwrap()
    }

    pub fn get_balance(env: Env) -> i128 {
        token_client(&env).balance(&env.current_contract_address())
    }

    pub fn get_account(env: Env) -> AccountView {
        let policy = Self::get_policy(env.clone());
        let balance = Self::get_balance(env.clone());
        let now = env.ledger().timestamp();
        let (index, end) = window_at(now, policy.anchor, policy.period_secs);
        let stored: Window = env.storage().instance().get(&Key::AccountWindow).unwrap();
        let s = env.storage().instance();
        AccountView {
            owner: Self::get_owner(env.clone()),
            token: Self::get_token(env.clone()),
            spendable: (balance - policy.floor).max(0),
            window_spent: if stored.index == index { stored.spent } else { 0 },
            window_ends_at: end,
            policy,
            balance,
            next_grant_id: s.get(&Key::NextGrantId).unwrap(),
            active_grants: s.get(&Key::ActiveGrants).unwrap(),
            ledger_time: now,
        }
    }

    /// `None` if no grant was ever created with this id.
    pub fn get_grant(env: Env, grant_id: u32) -> Option<GrantView> {
        let grant = get_grant_entry(&env, grant_id)?;
        let counter = get_counter(&env, grant_id);
        let now = env.ledger().timestamp();
        let (index, end) = if now < grant.valid_from { (0, grant.valid_from.saturating_add(grant.period_secs)) } else { window_at(now, grant.valid_from, grant.period_secs) };
        Some(GrantView {
            window_spent: if counter.window.index == index { counter.window.spent } else { 0 },
            window_ends_at: end,
            lifetime_spent: counter.lifetime_spent,
            next_sequence: counter.next_sequence,
            ledger_time: now,
            grant,
        })
    }
}

/// Everything `delegate_pay` will write, computed once the payment has passed every check.
struct Checked {
    counter: GrantCounter,
    account_window: Window,
    grant_window_spent: i128,
    lifetime_spent: i128,
    account_window_spent: i128,
}

/// Checks in a fixed order, so the first failing rule is the one reported.
#[allow(clippy::too_many_arguments)]
fn check_payment(env: &Env, grant_id: u32, grant_revision: u32, account_revision: u32, sequence: u64, recipient: &Address, amount: i128, request_expires_at: u64) -> Result<Checked, Error> {
    let grant = get_grant_entry(env, grant_id).ok_or(Error::GrantNotFound)?;
    let policy = CreditAccount::get_policy(env.clone());
    let now = env.ledger().timestamp();
    if grant.status == GrantStatus::Revoked {
        return Err(Error::GrantRevoked);
    }
    if policy.paused {
        return Err(Error::AccountPaused);
    }
    if grant.revision != grant_revision || policy.revision != account_revision {
        return Err(Error::StalePolicy);
    }
    let counter = get_counter(env, grant_id);
    if sequence != counter.next_sequence {
        return Err(Error::StaleSequence);
    }
    if now < grant.valid_from {
        return Err(Error::GrantNotYetValid);
    }
    if now >= grant.terms.valid_until {
        return Err(Error::GrantExpired);
    }
    if now >= request_expires_at {
        return Err(Error::RequestExpired);
    }
    if !grant.terms.recipients.contains(recipient) {
        return Err(Error::RecipientNotAllowed);
    }
    if amount <= 0 {
        return Err(Error::InvalidAmount);
    }
    if amount > grant.terms.max_per_payment {
        return Err(Error::PerPaymentLimit);
    }
    let (index, _) = window_at(now, grant.valid_from, grant.period_secs);
    let spent_before = if counter.window.index == index { counter.window.spent } else { 0 };
    let grant_window_spent = spent_before.checked_add(amount).ok_or(Error::Overflow)?;
    if grant_window_spent > grant.terms.period_cap {
        return Err(Error::PeriodLimit);
    }
    let lifetime_spent = counter.lifetime_spent.checked_add(amount).ok_or(Error::Overflow)?;
    if grant.terms.lifetime_cap.is_some_and(|cap| lifetime_spent > cap) {
        return Err(Error::LifetimeLimit);
    }
    let (account_index, _) = window_at(now, policy.anchor, policy.period_secs);
    let stored: Window = env.storage().instance().get(&Key::AccountWindow).unwrap();
    let account_before = if stored.index == account_index { stored.spent } else { 0 };
    let account_window_spent = account_before.checked_add(amount).ok_or(Error::Overflow)?;
    if policy.window_cap.is_some_and(|cap| account_window_spent > cap) {
        return Err(Error::AccountPeriodLimit);
    }
    let balance = CreditAccount::get_balance(env.clone());
    if amount > balance {
        return Err(Error::InsufficientFunds);
    }
    if balance - amount < policy.floor {
        return Err(Error::ProtectedBalance);
    }
    let mut counter = counter;
    counter.window = Window { index, spent: spent_before };
    Ok(Checked {
        counter,
        account_window: Window { index: account_index, spent: account_before },
        grant_window_spent,
        lifetime_spent,
        account_window_spent,
    })
}

fn check_terms(env: &Env, t: &GrantTerms) {
    let now = env.ledger().timestamp();
    let this = env.current_contract_address();
    let mut ok = t.max_per_payment > 0
        && t.period_cap >= t.max_per_payment
        && t.lifetime_cap.map_or(true, |c| c >= t.max_per_payment)
        && t.valid_until > now
        && t.valid_until - now <= MAX_GRANT_SECS
        && !t.recipients.is_empty()
        && t.recipients.len() <= MAX_RECIPIENTS;
    // Recipients must be distinct and never the account itself.
    for (i, r) in t.recipients.iter().enumerate() {
        if r == this || t.recipients.iter().skip(i + 1).any(|other| other == r) {
            ok = false;
        }
    }
    if !ok {
        panic_with_error!(env, Error::InvalidPolicy);
    }
}

/// The window containing `now` and the timestamp it ends at. `now` must be at or after `anchor`.
fn window_at(now: u64, anchor: u64, period: u64) -> (u64, u64) {
    let index = now.saturating_sub(anchor) / period;
    (index, anchor.saturating_add((index + 1).saturating_mul(period)))
}

fn active_grant(env: &Env, grant_id: u32, expected_revision: u32) -> Grant {
    let grant = get_grant_entry(env, grant_id).unwrap_or_else(|| panic_with_error!(env, Error::GrantNotFound));
    if grant.status == GrantStatus::Revoked {
        panic_with_error!(env, Error::GrantRevoked);
    }
    if grant.revision != expected_revision {
        panic_with_error!(env, Error::StalePolicy);
    }
    grant
}

fn next_revision(env: &Env, revision: u32) -> u32 {
    revision.checked_add(1).unwrap_or_else(|| panic_with_error!(env, Error::Overflow))
}

fn get_grant_entry(env: &Env, id: u32) -> Option<Grant> {
    let grant = env.storage().persistent().get(&Key::Grant(id));
    if grant.is_some() {
        env.storage().persistent().extend_ttl(&Key::Grant(id), TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    grant
}

/// A grant always has a counter; if it cannot be read the call fails rather than counting from zero.
fn get_counter(env: &Env, id: u32) -> GrantCounter {
    let counter = env.storage().persistent().get(&Key::Counter(id)).unwrap_or_else(|| panic_with_error!(env, Error::ArchivedState));
    env.storage().persistent().extend_ttl(&Key::Counter(id), TTL_THRESHOLD, TTL_EXTEND_TO);
    counter
}

fn put_grant(env: &Env, id: u32, grant: &Grant) {
    env.storage().persistent().set(&Key::Grant(id), grant);
    env.storage().persistent().extend_ttl(&Key::Grant(id), TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn put_counter(env: &Env, id: u32, counter: &GrantCounter) {
    env.storage().persistent().set(&Key::Counter(id), counter);
    env.storage().persistent().extend_ttl(&Key::Counter(id), TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn owner_auth(env: &Env) -> Address {
    let owner = CreditAccount::get_owner(env.clone());
    owner.require_auth();
    owner
}

fn token_client(env: &Env) -> token::Client<'_> {
    token::Client::new(env, &CreditAccount::get_token(env.clone()))
}

fn positive(env: &Env, amount: i128) {
    if amount <= 0 {
        panic_with_error!(env, Error::InvalidAmount);
    }
}

fn bump_instance(env: &Env) {
    env.storage().instance().extend_ttl(TTL_THRESHOLD, TTL_EXTEND_TO);
}
