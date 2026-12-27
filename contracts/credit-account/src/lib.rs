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
//!
//! Liquidity intents: an intent is one exact obligation (recipient, amount, deadline) that cash is
//! reserved against until it is settled exactly once, cancelled by the owner, or released once
//! expired or stale. Reserved cash is not spendable by anything else: not by owner withdrawals, owner
//! payments, other intents or `delegate_pay`. A delegated intent commits its full target against its
//! grant's and the account's budgets when it opens, so overlapping obligations can never promise more
//! than the caps allow; settlement turns that commitment into spend, release returns it.
//!
//! Owner, token, account policy and the reserved total live in instance storage; each grant, its
//! counters and each intent live in their own persistent entries. Archived entries cannot be read
//! until restored, so a missing grant, counter or intent fails the call instead of reading as zero.
#![no_std]

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, panic_with_error, token,
    Address, BytesN, Env, Vec,
};

#[cfg(test)]
mod test;

pub const MAX_RECIPIENTS: u32 = 10;
pub const MAX_ACTIVE_GRANTS: u32 = 10;
pub const MAX_ACTIVE_INTENTS: u32 = 20;
pub const MIN_PERIOD_SECS: u64 = 60;
pub const MAX_PERIOD_SECS: u64 = 31 * 24 * 60 * 60;
/// A grant may not be valid for more than a year from when it is created or edited.
pub const MAX_GRANT_SECS: u64 = 366 * 24 * 60 * 60;

/// What a grant's delegate may do, as bits of `GrantTerms::actions`. The owner grants each one
/// explicitly; nothing is implied by another. The owner itself needs none of them.
/// `delegate_pay`: a direct payment to an approved recipient.
pub const ACT_PAY: u32 = 1;
/// `open_intent` under this grant, signed by the delegate.
pub const ACT_OPEN: u32 = 2;
/// `reserve_cash` above the floor for an intent under this grant.
pub const ACT_RESERVE: u32 = 4;
/// `settle_intent` for an intent under this grant. An intent may only name a grant that has it.
pub const ACT_SETTLE: u32 = 8;
pub const ACT_ALL: u32 = ACT_PAY | ACT_OPEN | ACT_RESERVE | ACT_SETTLE;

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
    IntentNotFound = 21,
    DuplicateIntent = 22,
    IntentClosed = 23,
    IntentExpired = 24,
    NotFullyFunded = 25,
    OverReserve = 26,
    InsufficientFreeCash = 27,
    TooManyIntents = 28,
    NotReleasable = 29,
    Unauthorized = 30,
    ExpiryTooLate = 31,
    /// The grant does not allow this action (see `ACT_*`).
    ActionNotAllowed = 32,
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
    /// `ACT_*` bits: what the delegate may do. At least one, none unknown.
    pub actions: u32,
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

/// Spend in one window, plus what open delegated intents have committed in it. Never reset by a
/// policy edit: only by the window passing.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Window {
    pub index: u64,
    pub spent: i128,
    pub committed: i128,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GrantCounter {
    pub window: Window,
    pub lifetime_spent: i128,
    /// Targets of open delegated intents on this grant, not yet settled or released.
    pub lifetime_committed: i128,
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
    /// Cash held for open intents. Nothing else may spend it.
    pub reserved: i128,
    /// What delegates could spend or reserve now, ignoring caps: balance above reserved and the floor.
    pub spendable: i128,
    pub window_spent: i128,
    pub window_committed: i128,
    pub window_ends_at: u64,
    pub next_grant_id: u32,
    pub active_grants: u32,
    pub next_intent_id: u64,
    pub active_intents: u32,
    pub ledger_time: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct GrantView {
    pub grant: Grant,
    pub window_spent: i128,
    pub window_committed: i128,
    pub window_ends_at: u64,
    pub lifetime_spent: i128,
    pub lifetime_committed: i128,
    pub next_sequence: u64,
    pub ledger_time: u64,
}

#[contracttype]
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum IntentState {
    /// Accepting reservations; funded once `reserved == target`.
    Open,
    Settled,
    Canceled,
    /// Expired, or its grant or the account policy changed, and its reservation was returned.
    Released,
}

/// One exact obligation. Recipient, target, deadline and authority never change after opening.
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Intent {
    /// Unique per account, for ever: binds the app's request (no invoice text on chain).
    pub digest: BytesN<32>,
    pub recipient: Address,
    pub target: i128,
    pub reserved: i128,
    /// Settlement must happen strictly before this ledger timestamp.
    pub expires_at: u64,
    /// `None`: only the owner settles. `Some`: that grant's delegate settles, under that grant.
    pub grant_id: Option<u32>,
    pub grant_revision: u32,
    pub account_revision: u32,
    /// The budget windows the target was committed in.
    pub grant_window: u64,
    pub account_window: u64,
    pub state: IntentState,
    pub created_at: u64,
    pub closed_at: u64,
}

#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct IntentView {
    pub id: u64,
    pub intent: Intent,
    /// 0 if the intent's settler could settle it now, else the `Error` code that would stop it.
    pub blocker: u32,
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
    Reserved,
    NextIntentId,
    ActiveIntents,
    Intent(u64),
    Digest(BytesN<32>),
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

#[contractevent]
pub struct IntentOpened {
    #[topic]
    pub intent_id: u64,
    #[topic]
    pub recipient: Address,
    pub digest: BytesN<32>,
    pub target: i128,
    pub expires_at: u64,
    pub grant_id: Option<u32>,
}

#[contractevent]
pub struct IntentFunded {
    #[topic]
    pub intent_id: u64,
    pub amount: i128,
    pub reserved: i128,
    /// True when the cash arrived with this call; false when it was already in the account.
    pub deposited: bool,
    pub funding_ref: BytesN<32>,
}

#[contractevent]
pub struct IntentSettled {
    #[topic]
    pub intent_id: u64,
    #[topic]
    pub recipient: Address,
    pub amount: i128,
    pub digest: BytesN<32>,
    pub settled_by: Address,
    pub grant_id: Option<u32>,
}

#[contractevent]
pub struct IntentClosed {
    #[topic]
    pub intent_id: u64,
    pub state: IntentState,
    pub released: i128,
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
        s.set(&Key::AccountWindow, &Window { index: 0, spent: 0, committed: 0 });
        s.set(&Key::Reserved, &0i128);
        s.set(&Key::NextIntentId, &1u64);
        s.set(&Key::ActiveIntents, &0u32);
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

    /// A payment the owner reviewed and signed. It does not use any grant's budget, and it cannot
    /// spend cash reserved for an intent: cancel the intent first.
    pub fn owner_pay(env: Env, recipient: Address, amount: i128, payment_ref: BytesN<32>) {
        owner_auth(&env);
        positive(&env, amount);
        if recipient == env.current_contract_address() {
            panic_with_error!(&env, Error::InvalidPolicy);
        }
        owner_can_spend(&env, amount);
        token_client(&env).transfer(&env.current_contract_address(), &recipient, &amount);
        bump_instance(&env);
        OwnerPayment { recipient, amount, payment_ref }.publish(&env);
    }

    /// Always open to the owner, paused or not, whatever the grants, for everything not reserved for
    /// an intent. Cancelling an intent returns its reservation. Pays only the owner.
    pub fn owner_withdraw(env: Env, amount: i128) {
        let owner = owner_auth(&env);
        positive(&env, amount);
        owner_can_spend(&env, amount);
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
        put_counter(&env, id, &GrantCounter { window: Window { index: 0, spent: 0, committed: 0 }, lifetime_spent: 0, lifetime_committed: 0, next_sequence: 1 });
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

    // ----- Liquidity intents -----

    /// Opens one exact obligation and returns its id. The owner may open either kind; a grant's
    /// delegate may open one under its own grant. A delegated intent must pass every rule a payment of
    /// `target` to `recipient` would, must expire within the current grant and account windows and
    /// the grant's life, and commits its full target against the grant's per-window and lifetime caps
    /// and the account's window cap at once.
    #[allow(clippy::too_many_arguments)]
    pub fn open_intent(env: Env, actor: Address, digest: BytesN<32>, recipient: Address, target: i128, expires_at: u64, grant_id: Option<u32>, grant_revision: u32, account_revision: u32) -> u64 {
        actor.require_auth();
        let owner = Self::get_owner(env.clone());
        let policy = Self::get_policy(env.clone());
        let now = env.ledger().timestamp();
        let s = env.storage().persistent();
        if s.has(&Key::Digest(digest.clone())) {
            panic_with_error!(&env, Error::DuplicateIntent);
        }
        positive(&env, target);
        if expires_at <= now {
            panic_with_error!(&env, Error::IntentExpired);
        }
        if recipient == env.current_contract_address() || recipient == owner {
            panic_with_error!(&env, Error::InvalidPolicy);
        }
        if policy.revision != account_revision {
            panic_with_error!(&env, Error::StalePolicy);
        }
        let active: u32 = env.storage().instance().get(&Key::ActiveIntents).unwrap();
        if active >= MAX_ACTIVE_INTENTS {
            panic_with_error!(&env, Error::TooManyIntents);
        }
        let (grant_revision, grant_window, account_window) = match grant_id {
            None => {
                if actor != owner {
                    panic_with_error!(&env, Error::Unauthorized);
                }
                (0, 0, 0)
            }
            Some(gid) => commit(&env, &actor, &owner, &policy, gid, grant_revision, &recipient, target, expires_at).unwrap_or_else(|e| panic_with_error!(&env, e)),
        };
        let i = env.storage().instance();
        let id: u64 = i.get(&Key::NextIntentId).unwrap();
        i.set(&Key::NextIntentId, &id.checked_add(1).unwrap_or_else(|| panic_with_error!(&env, Error::Overflow)));
        i.set(&Key::ActiveIntents, &(active + 1));
        let intent = Intent {
            digest: digest.clone(),
            recipient: recipient.clone(),
            target,
            reserved: 0,
            expires_at,
            grant_id,
            grant_revision,
            account_revision,
            grant_window,
            account_window,
            state: IntentState::Open,
            created_at: now,
            closed_at: 0,
        };
        put_intent(&env, id, &intent);
        s.set(&Key::Digest(digest.clone()), &id);
        s.extend_ttl(&Key::Digest(digest.clone()), TTL_THRESHOLD, TTL_EXTEND_TO);
        bump_instance(&env);
        IntentOpened { intent_id: id, recipient, digest, target, expires_at, grant_id }.publish(&env);
        id
    }

    /// Holds cash already in the account for an open intent. The owner may use any unreserved cash;
    /// the intent's delegate only cash above the protected floor. Never more than the intent still needs.
    pub fn reserve_cash(env: Env, actor: Address, intent_id: u64, amount: i128, funding_ref: BytesN<32>) {
        actor.require_auth();
        let owner = Self::get_owner(env.clone());
        let mut intent = open_intent_entry(&env, intent_id);
        let is_owner = actor == owner;
        if !is_owner {
            let gid = intent.grant_id.unwrap_or_else(|| panic_with_error!(&env, Error::Unauthorized));
            let grant = get_grant_entry(&env, gid).unwrap_or_else(|| panic_with_error!(&env, Error::GrantNotFound));
            if actor != grant.delegate {
                panic_with_error!(&env, Error::Unauthorized);
            }
            if grant.terms.actions & ACT_RESERVE == 0 {
                panic_with_error!(&env, Error::ActionNotAllowed);
            }
            if Self::get_policy(env.clone()).paused {
                panic_with_error!(&env, Error::AccountPaused);
            }
        }
        positive(&env, amount);
        if amount > intent.target - intent.reserved {
            panic_with_error!(&env, Error::OverReserve);
        }
        let floor = if is_owner { 0 } else { Self::get_policy(env.clone()).floor };
        if amount > unreserved(&env) - floor {
            panic_with_error!(&env, Error::InsufficientFreeCash);
        }
        hold(&env, intent_id, &mut intent, amount, false, funding_ref);
    }

    /// The owner sends new USDC from their own wallet straight into an intent's reservation. Checked
    /// before any token moves, so a closed, expired or overfilled intent never takes the deposit.
    pub fn deposit_for_intent(env: Env, intent_id: u64, amount: i128, funding_ref: BytesN<32>) {
        let owner = owner_auth(&env);
        let mut intent = open_intent_entry(&env, intent_id);
        positive(&env, amount);
        if amount > intent.target - intent.reserved {
            panic_with_error!(&env, Error::OverReserve);
        }
        token_client(&env).transfer(&owner, &env.current_contract_address(), &amount);
        hold(&env, intent_id, &mut intent, amount, true, funding_ref);
    }

    /// Pays the intent's exact target to its recipient, once. A delegated intent is settled by its
    /// grant's delegate with no owner signature, if the grant and account policy are unchanged since
    /// it opened and the account stays above its floor; an owner-only intent by the owner. The intent
    /// is closed and the counters moved before the token transfer, in one invocation: if the
    /// transfer fails, nothing is recorded.
    pub fn settle_intent(env: Env, actor: Address, intent_id: u64) {
        actor.require_auth();
        let mut intent = check_settle(&env, intent_id, Some(&actor)).unwrap_or_else(|e| panic_with_error!(&env, e));
        let now = env.ledger().timestamp();
        if let Some(gid) = intent.grant_id {
            let mut counter = get_counter(&env, gid);
            if counter.window.index == intent.grant_window {
                counter.window.committed = sub(&env, counter.window.committed, intent.target);
                counter.window.spent = add(&env, counter.window.spent, intent.target);
            }
            counter.lifetime_committed = sub(&env, counter.lifetime_committed, intent.target);
            counter.lifetime_spent = add(&env, counter.lifetime_spent, intent.target);
            put_counter(&env, gid, &counter);
            let mut account: Window = env.storage().instance().get(&Key::AccountWindow).unwrap();
            if account.index == intent.account_window {
                account.committed = sub(&env, account.committed, intent.target);
                account.spent = add(&env, account.spent, intent.target);
                env.storage().instance().set(&Key::AccountWindow, &account);
            }
        }
        set_reserved(&env, sub(&env, get_reserved(&env), intent.target));
        intent.reserved = 0;
        close(&env, intent_id, &mut intent, IntentState::Settled, now);
        token_client(&env).transfer(&env.current_contract_address(), &intent.recipient, &intent.target);
        IntentSettled { intent_id, recipient: intent.recipient.clone(), amount: intent.target, digest: intent.digest.clone(), settled_by: actor, grant_id: intent.grant_id }.publish(&env);
    }

    /// The owner closes an unsettled intent. Its reservation becomes free cash again and its
    /// commitment is returned to the budgets. Nothing is paid to anyone.
    pub fn cancel_intent(env: Env, intent_id: u64) {
        owner_auth(&env);
        let mut intent = open_intent_entry_any(&env, intent_id);
        release(&env, intent_id, &mut intent, IntentState::Canceled);
    }

    /// Anyone may close an intent that can no longer settle: past its deadline, or a delegated intent
    /// whose grant was revoked, expired or edited, or whose account policy changed. Release only: the
    /// reservation returns to the account's free cash.
    pub fn release_intent(env: Env, intent_id: u64) {
        let mut intent = open_intent_entry_any(&env, intent_id);
        if !releasable(&env, &intent) {
            panic_with_error!(&env, Error::NotReleasable);
        }
        release(&env, intent_id, &mut intent, IntentState::Released);
    }

    /// The checks `settle_intent` runs for the intent's own settler, without any effect. 0 if it
    /// would settle now, else the `Error` code. Not a promise: state can change.
    pub fn preview_settlement(env: Env, intent_id: u64) -> u32 {
        match check_settle(&env, intent_id, None) {
            Ok(_) => 0,
            Err(e) => e as u32,
        }
    }

    /// `None` if no intent was ever opened with this id.
    pub fn get_intent(env: Env, intent_id: u64) -> Option<IntentView> {
        let intent = get_intent_entry(&env, intent_id)?;
        let blocker = match check_settle(&env, intent_id, None) {
            Ok(_) => 0,
            Err(e) => e as u32,
        };
        Some(IntentView { id: intent_id, intent, blocker, ledger_time: env.ledger().timestamp() })
    }

    /// The intent opened with this digest, if any.
    pub fn intent_by_digest(env: Env, digest: BytesN<32>) -> Option<u64> {
        env.storage().persistent().get(&Key::Digest(digest))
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
        let w = current(&stored, index);
        let reserved = get_reserved(&env);
        let s = env.storage().instance();
        AccountView {
            owner: Self::get_owner(env.clone()),
            token: Self::get_token(env.clone()),
            spendable: (balance - reserved - policy.floor).max(0),
            reserved,
            window_spent: w.spent,
            window_committed: w.committed,
            window_ends_at: end,
            policy,
            balance,
            next_grant_id: s.get(&Key::NextGrantId).unwrap(),
            active_grants: s.get(&Key::ActiveGrants).unwrap(),
            next_intent_id: s.get(&Key::NextIntentId).unwrap(),
            active_intents: s.get(&Key::ActiveIntents).unwrap(),
            ledger_time: now,
        }
    }

    /// `None` if no grant was ever created with this id.
    pub fn get_grant(env: Env, grant_id: u32) -> Option<GrantView> {
        let grant = get_grant_entry(&env, grant_id)?;
        let counter = get_counter(&env, grant_id);
        let now = env.ledger().timestamp();
        let (index, end) = if now < grant.valid_from { (0, grant.valid_from.saturating_add(grant.period_secs)) } else { window_at(now, grant.valid_from, grant.period_secs) };
        let w = current(&counter.window, index);
        Some(GrantView {
            window_spent: w.spent,
            window_committed: w.committed,
            window_ends_at: end,
            lifetime_spent: counter.lifetime_spent,
            lifetime_committed: counter.lifetime_committed,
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
    if grant.terms.actions & ACT_PAY == 0 {
        return Err(Error::ActionNotAllowed);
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
    // Budget already committed to open intents counts as used.
    let (index, _) = window_at(now, grant.valid_from, grant.period_secs);
    let gw = current(&counter.window, index);
    let grant_window_spent = gw.spent.checked_add(amount).ok_or(Error::Overflow)?;
    if grant_window_spent.checked_add(gw.committed).ok_or(Error::Overflow)? > grant.terms.period_cap {
        return Err(Error::PeriodLimit);
    }
    let lifetime_spent = counter.lifetime_spent.checked_add(amount).ok_or(Error::Overflow)?;
    if grant.terms.lifetime_cap.is_some_and(|cap| lifetime_spent.saturating_add(counter.lifetime_committed) > cap) {
        return Err(Error::LifetimeLimit);
    }
    let (account_index, _) = window_at(now, policy.anchor, policy.period_secs);
    let stored: Window = env.storage().instance().get(&Key::AccountWindow).unwrap();
    let aw = current(&stored, account_index);
    let account_window_spent = aw.spent.checked_add(amount).ok_or(Error::Overflow)?;
    if policy.window_cap.is_some_and(|cap| account_window_spent.saturating_add(aw.committed) > cap) {
        return Err(Error::AccountPeriodLimit);
    }
    // Cash reserved for intents is not there for `delegate_pay`.
    let free = unreserved(env);
    if amount > free {
        return Err(if amount > CreditAccount::get_balance(env.clone()) { Error::InsufficientFunds } else { Error::InsufficientFreeCash });
    }
    if free - amount < policy.floor {
        return Err(Error::ProtectedBalance);
    }
    let mut counter = counter;
    counter.window = gw;
    Ok(Checked {
        counter,
        account_window: aw,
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
        && t.recipients.len() <= MAX_RECIPIENTS
        && t.actions != 0
        && t.actions & !ACT_ALL == 0;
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

/// The window as of `index`: the stored one if it is still current, else a fresh empty one.
fn current(w: &Window, index: u64) -> Window {
    if w.index == index { w.clone() } else { Window { index, spent: 0, committed: 0 } }
}

/// Checks a delegated intent against its grant and the account and commits its target. Returns the
/// grant revision and the grant and account window indices it was committed in.
#[allow(clippy::too_many_arguments)]
fn commit(env: &Env, actor: &Address, owner: &Address, policy: &AccountPolicy, gid: u32, grant_revision: u32, recipient: &Address, target: i128, expires_at: u64) -> Result<(u32, u64, u64), Error> {
    let grant = get_grant_entry(env, gid).ok_or(Error::GrantNotFound)?;
    let now = env.ledger().timestamp();
    if actor != owner && *actor != grant.delegate {
        return Err(Error::Unauthorized);
    }
    if grant.status == GrantStatus::Revoked {
        return Err(Error::GrantRevoked);
    }
    if actor != owner && policy.paused {
        return Err(Error::AccountPaused);
    }
    if grant.revision != grant_revision {
        return Err(Error::StalePolicy);
    }
    // A delegate opens only with OPEN; any delegated intent must be settleable by its grant.
    if (actor != owner && grant.terms.actions & ACT_OPEN == 0) || grant.terms.actions & ACT_SETTLE == 0 {
        return Err(Error::ActionNotAllowed);
    }
    if now < grant.valid_from {
        return Err(Error::GrantNotYetValid);
    }
    if now >= grant.terms.valid_until {
        return Err(Error::GrantExpired);
    }
    if !grant.terms.recipients.contains(recipient) {
        return Err(Error::RecipientNotAllowed);
    }
    if target > grant.terms.max_per_payment {
        return Err(Error::PerPaymentLimit);
    }
    let (gi, g_end) = window_at(now, grant.valid_from, grant.period_secs);
    let (ai, a_end) = window_at(now, policy.anchor, policy.period_secs);
    if expires_at > grant.terms.valid_until.min(g_end).min(a_end) {
        return Err(Error::ExpiryTooLate);
    }
    let mut counter = get_counter(env, gid);
    let mut gw = current(&counter.window, gi);
    let g_committed = gw.committed.checked_add(target).ok_or(Error::Overflow)?;
    if gw.spent.checked_add(g_committed).ok_or(Error::Overflow)? > grant.terms.period_cap {
        return Err(Error::PeriodLimit);
    }
    let l_committed = counter.lifetime_committed.checked_add(target).ok_or(Error::Overflow)?;
    if grant.terms.lifetime_cap.is_some_and(|cap| counter.lifetime_spent.saturating_add(l_committed) > cap) {
        return Err(Error::LifetimeLimit);
    }
    let stored: Window = env.storage().instance().get(&Key::AccountWindow).unwrap();
    let mut aw = current(&stored, ai);
    let a_committed = aw.committed.checked_add(target).ok_or(Error::Overflow)?;
    if policy.window_cap.is_some_and(|cap| aw.spent.saturating_add(a_committed) > cap) {
        return Err(Error::AccountPeriodLimit);
    }
    gw.committed = g_committed;
    counter.window = gw;
    counter.lifetime_committed = l_committed;
    put_counter(env, gid, &counter);
    aw.committed = a_committed;
    env.storage().instance().set(&Key::AccountWindow, &aw);
    Ok((grant.revision, gi, ai))
}

/// In a fixed order, so the first failing rule is the one reported. With `actor`, also checks that
/// it is this intent's settler.
fn check_settle(env: &Env, intent_id: u64, actor: Option<&Address>) -> Result<Intent, Error> {
    let intent = get_intent_entry(env, intent_id).ok_or(Error::IntentNotFound)?;
    if intent.state != IntentState::Open {
        return Err(Error::IntentClosed);
    }
    let now = env.ledger().timestamp();
    let policy = CreditAccount::get_policy(env.clone());
    let grant = match intent.grant_id {
        Some(gid) => Some(get_grant_entry(env, gid).ok_or(Error::GrantNotFound)?),
        None => None,
    };
    if let Some(actor) = actor {
        let settler = match &grant {
            Some(g) => g.delegate.clone(),
            None => CreditAccount::get_owner(env.clone()),
        };
        if *actor != settler {
            return Err(Error::Unauthorized);
        }
    }
    if now >= intent.expires_at {
        return Err(Error::IntentExpired);
    }
    if let Some(g) = &grant {
        if g.status == GrantStatus::Revoked {
            return Err(Error::GrantRevoked);
        }
        if policy.paused {
            return Err(Error::AccountPaused);
        }
        if g.revision != intent.grant_revision || policy.revision != intent.account_revision {
            return Err(Error::StalePolicy);
        }
        if now >= g.terms.valid_until {
            return Err(Error::GrantExpired);
        }
        // Unreachable while the revision matches (open requires SETTLE); kept as a hard check.
        if g.terms.actions & ACT_SETTLE == 0 {
            return Err(Error::ActionNotAllowed);
        }
    }
    if intent.reserved < intent.target {
        return Err(Error::NotFullyFunded);
    }
    let balance = CreditAccount::get_balance(env.clone());
    let reserved = get_reserved(env);
    if balance < reserved {
        return Err(Error::InsufficientFunds);
    }
    if grant.is_some() && balance - reserved < policy.floor {
        return Err(Error::ProtectedBalance);
    }
    Ok(intent)
}

fn releasable(env: &Env, intent: &Intent) -> bool {
    let now = env.ledger().timestamp();
    if now >= intent.expires_at {
        return true;
    }
    let Some(gid) = intent.grant_id else { return false };
    let policy = CreditAccount::get_policy(env.clone());
    match get_grant_entry(env, gid) {
        None => true,
        Some(g) => g.status == GrantStatus::Revoked || g.revision != intent.grant_revision || policy.revision != intent.account_revision || now >= g.terms.valid_until,
    }
}

/// Returns an intent's reservation to free cash and its commitment to the budgets, then closes it.
fn release(env: &Env, intent_id: u64, intent: &mut Intent, state: IntentState) {
    if let Some(gid) = intent.grant_id {
        let mut counter = get_counter(env, gid);
        // A window that has since passed already dropped its commitments with it.
        if counter.window.index == intent.grant_window {
            counter.window.committed = sub(env, counter.window.committed, intent.target);
        }
        counter.lifetime_committed = sub(env, counter.lifetime_committed, intent.target);
        put_counter(env, gid, &counter);
        let mut account: Window = env.storage().instance().get(&Key::AccountWindow).unwrap();
        if account.index == intent.account_window {
            account.committed = sub(env, account.committed, intent.target);
            env.storage().instance().set(&Key::AccountWindow, &account);
        }
    }
    let released = intent.reserved;
    set_reserved(env, sub(env, get_reserved(env), released));
    intent.reserved = 0;
    close(env, intent_id, intent, state, env.ledger().timestamp());
    IntentClosed { intent_id, state, released }.publish(env);
}

fn hold(env: &Env, intent_id: u64, intent: &mut Intent, amount: i128, deposited: bool, funding_ref: BytesN<32>) {
    intent.reserved = add(env, intent.reserved, amount);
    set_reserved(env, add(env, get_reserved(env), amount));
    put_intent(env, intent_id, intent);
    bump_instance(env);
    IntentFunded { intent_id, amount, reserved: intent.reserved, deposited, funding_ref }.publish(env);
}

fn close(env: &Env, intent_id: u64, intent: &mut Intent, state: IntentState, now: u64) {
    intent.state = state;
    intent.closed_at = now;
    put_intent(env, intent_id, intent);
    let i = env.storage().instance();
    let active: u32 = i.get(&Key::ActiveIntents).unwrap();
    i.set(&Key::ActiveIntents, &active.saturating_sub(1));
    bump_instance(env);
}

/// An open intent that is still before its deadline.
fn open_intent_entry(env: &Env, intent_id: u64) -> Intent {
    let intent = open_intent_entry_any(env, intent_id);
    if env.ledger().timestamp() >= intent.expires_at {
        panic_with_error!(env, Error::IntentExpired);
    }
    intent
}

fn open_intent_entry_any(env: &Env, intent_id: u64) -> Intent {
    let intent = get_intent_entry(env, intent_id).unwrap_or_else(|| panic_with_error!(env, Error::IntentNotFound));
    if intent.state != IntentState::Open {
        panic_with_error!(env, Error::IntentClosed);
    }
    intent
}

fn get_intent_entry(env: &Env, id: u64) -> Option<Intent> {
    let intent = env.storage().persistent().get(&Key::Intent(id));
    if intent.is_some() {
        env.storage().persistent().extend_ttl(&Key::Intent(id), TTL_THRESHOLD, TTL_EXTEND_TO);
    }
    intent
}

fn put_intent(env: &Env, id: u64, intent: &Intent) {
    env.storage().persistent().set(&Key::Intent(id), intent);
    env.storage().persistent().extend_ttl(&Key::Intent(id), TTL_THRESHOLD, TTL_EXTEND_TO);
}

fn get_reserved(env: &Env) -> i128 {
    env.storage().instance().get(&Key::Reserved).unwrap_or_else(|| panic_with_error!(env, Error::ArchivedState))
}

fn set_reserved(env: &Env, v: i128) {
    env.storage().instance().set(&Key::Reserved, &v);
}

/// The owner may move anything not reserved for an intent.
fn owner_can_spend(env: &Env, amount: i128) {
    if amount > CreditAccount::get_balance(env.clone()) {
        panic_with_error!(env, Error::InsufficientFunds);
    }
    if amount > unreserved(env) {
        panic_with_error!(env, Error::InsufficientFreeCash);
    }
}

/// Balance not held for any intent. Can be negative only if the token took funds away (clawback).
fn unreserved(env: &Env) -> i128 {
    CreditAccount::get_balance(env.clone()) - get_reserved(env)
}

fn add(env: &Env, a: i128, b: i128) -> i128 {
    a.checked_add(b).unwrap_or_else(|| panic_with_error!(env, Error::Overflow))
}

fn sub(env: &Env, a: i128, b: i128) -> i128 {
    let v = a.checked_sub(b).unwrap_or_else(|| panic_with_error!(env, Error::Overflow));
    if v < 0 {
        panic_with_error!(env, Error::Overflow);
    }
    v
}
