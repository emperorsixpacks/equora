extern crate std;

use proptest::prelude::*;
use soroban_sdk::{
    testutils::{Address as _, Events as _, IssuerFlags, Ledger as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, BytesN, Env, IntoVal, InvokeError, Val, Vec,
};

use crate::{CreditAccount, CreditAccountClient, Error, GrantStatus, GrantTerms, IntentState, ACT_ALL, ACT_OPEN, ACT_PAY, ACT_RESERVE, ACT_SETTLE, MAX_ACTIVE_GRANTS, MAX_RECIPIENTS};

const DAY: u64 = 86_400;
const PERIOD: u64 = 30 * DAY;
const T0: u64 = 1_000_000;

struct Fixture<'a> {
    env: Env,
    acct: CreditAccountClient<'a>,
    token: TokenClient<'a>,
    sac: StellarAssetClient<'a>,
    owner: Address,
    cloud: Address,
    research: Address,
    vendor_a: Address,
    vendor_b: Address,
}

fn terms(env: &Env, per: i128, cap: i128, lifetime: Option<i128>, until: u64, recipients: &[&Address]) -> GrantTerms {
    let mut list = Vec::new(env);
    for r in recipients {
        list.push_back((*r).clone());
    }
    GrantTerms { max_per_payment: per, period_cap: cap, lifetime_cap: lifetime, valid_until: until, recipients: list, actions: ACT_ALL }
}

fn id(env: &Env, n: u8) -> BytesN<32> {
    BytesN::from_array(env, &[n; 32])
}

/// The demo from the plan: 100 deposited, account cap 25 per 30 days, floor 5.
/// Grant 1 (Cloud) may pay vendor A 5 per payment, 20 per window. Grant 2 (Research) may pay
/// vendor B 2 per payment, 10 per window.
fn setup<'a>() -> Fixture<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let asset = env.register_stellar_asset_contract_v2(Address::generate(&env));
    asset.issuer().set_flag(IssuerFlags::RevocableFlag);
    let token = TokenClient::new(&env, &asset.address());
    let sac = StellarAssetClient::new(&env, &asset.address());
    let owner = Address::generate(&env);
    let (cloud, research, vendor_a, vendor_b) = (Address::generate(&env), Address::generate(&env), Address::generate(&env), Address::generate(&env));
    sac.mint(&owner, &1000);
    let addr = env.register(CreditAccount, (owner.clone(), asset.address(), PERIOD, Some(25i128), 5i128));
    let acct = CreditAccountClient::new(&env, &addr);
    acct.deposit(&owner, &100, &id(&env, 0));
    let g1 = acct.create_grant(&cloud, &PERIOD, &T0, &terms(&env, 5, 20, None, T0 + 90 * DAY, &[&vendor_a]));
    let g2 = acct.create_grant(&research, &PERIOD, &T0, &terms(&env, 2, 10, None, T0 + 90 * DAY, &[&vendor_b]));
    assert_eq!((g1, g2), (1, 2));
    Fixture { env, acct, token, sac, owner, cloud, research, vendor_a, vendor_b }
}

fn fails<T: std::fmt::Debug, E: std::fmt::Debug>(result: Result<Result<T, E>, Result<soroban_sdk::Error, InvokeError>>, expected: Error) {
    match result {
        Err(Ok(e)) => assert_eq!(e, soroban_sdk::Error::from_contract_error(expected as u32)),
        other => panic!("expected {expected:?}, got {other:?}"),
    }
}

/// Authorize exactly one call by one address, and nothing else.
fn only(f: &Fixture, who: &Address, fn_name: &str, args: Vec<Val>) {
    f.env.mock_auths(&[MockAuth { address: who, invoke: &MockAuthInvoke { contract: &f.acct.address, fn_name, args, sub_invokes: &[] } }]);
}

/// A delegated payment with the current revisions and the grant's next sequence.
fn pay(f: &Fixture, grant: u32, recipient: &Address, amount: i128) -> Result<(), Error> {
    let g = f.acct.get_grant(&grant).unwrap();
    let rev = f.acct.get_policy().revision;
    let expires = f.env.ledger().timestamp() + 600;
    match f.acct.try_delegate_pay(&grant, &g.grant.revision, &rev, &g.next_sequence, &id(&f.env, g.next_sequence as u8), recipient, &amount, &expires) {
        Ok(_) => Ok(()),
        Err(Ok(e)) => Err(Error::try_from(e).unwrap()),
        Err(Err(e)) => panic!("host error {e:?}"),
    }
}


fn spent(f: &Fixture, grant: u32) -> i128 {
    f.acct.get_grant(&grant).unwrap().window_spent
}

// ----- Construction and owner controls -----

#[test]
fn constructor_needs_the_owners_signature() {
    let env = Env::default();
    env.mock_all_auths();
    let asset = env.register_stellar_asset_contract_v2(Address::generate(&env));
    let owner = Address::generate(&env);
    let addr = env.register(CreditAccount, (owner.clone(), asset.address(), PERIOD, None::<i128>, 0i128));
    // The deployment itself asked for the owner's signature over exactly these arguments.
    let auths = env.auths();
    assert_eq!(auths.len(), 1);
    assert_eq!(auths[0].0, owner);
    match &auths[0].1.function {
        soroban_sdk::testutils::AuthorizedFunction::Contract((contract, name, _)) => {
            assert_eq!(contract, &addr);
            assert_eq!(name, &soroban_sdk::Symbol::new(&env, "__constructor"));
        }
        other => panic!("unexpected auth {other:?}"),
    }
}

#[test]
fn constructor_pins_owner_token_and_policy() {
    let f = setup();
    assert_eq!(f.acct.get_owner(), f.owner);
    assert_eq!(f.acct.get_token(), f.token.address);
    let a = f.acct.get_account();
    assert_eq!((a.balance, a.spendable, a.policy.floor, a.policy.window_cap, a.active_grants, a.next_grant_id), (100, 95, 5, Some(25), 2, 3));
}

#[test]
fn owner_moves_real_tokens() {
    let f = setup();
    f.acct.owner_withdraw(&40);
    assert_eq!((f.acct.get_balance(), f.token.balance(&f.owner)), (60, 940));
    f.acct.owner_pay(&f.vendor_b, &10, &id(&f.env, 9));
    assert_eq!((f.acct.get_balance(), f.token.balance(&f.vendor_b)), (50, 10));
    fails(f.acct.try_owner_withdraw(&51), Error::InsufficientFunds);
    for bad in [0, -1, i128::MIN] {
        fails(f.acct.try_owner_withdraw(&bad), Error::InvalidAmount);
    }
    // Owner payments do not use any grant's budget.
    assert_eq!((spent(&f, 1), f.acct.get_account().window_spent), (0, 0));
}

#[test]
fn delegate_cannot_use_owner_controls() {
    let f = setup();
    let t = terms(&f.env, 50, 50, None, T0 + DAY, &[&f.cloud]);
    only(&f, &f.cloud, "owner_withdraw", (10i128,).into_val(&f.env));
    assert!(f.acct.try_owner_withdraw(&10).is_err());
    only(&f, &f.cloud, "update_grant", (1u32, 1u32, t.clone()).into_val(&f.env));
    assert!(f.acct.try_update_grant(&1, &1, &t).is_err());
    only(&f, &f.cloud, "revoke_grant", (2u32, 1u32).into_val(&f.env));
    assert!(f.acct.try_revoke_grant(&2, &1).is_err());
    only(&f, &f.cloud, "set_account_policy", (1u32, false, 0i128, None::<i128>).into_val(&f.env));
    assert!(f.acct.try_set_account_policy(&1, &false, &0, &None).is_err());
    only(&f, &f.cloud, "create_grant", (f.research.clone(), PERIOD, T0, t.clone()).into_val(&f.env));
    assert!(f.acct.try_create_grant(&f.research, &PERIOD, &T0, &t).is_err());
    only(&f, &f.cloud, "owner_pay", (f.cloud.clone(), 10i128, id(&f.env, 1)).into_val(&f.env));
    assert!(f.acct.try_owner_pay(&f.cloud, &10, &id(&f.env, 1)).is_err());
    assert_eq!(f.acct.get_balance(), 100);
}

#[test]
fn grant_terms_are_validated() {
    let f = setup();
    let e = &f.env;
    let a = &f.vendor_a;
    for bad in [
        terms(e, 0, 10, None, T0 + DAY, &[a]),
        terms(e, 10, 5, None, T0 + DAY, &[a]),
        terms(e, 5, 10, Some(4), T0 + DAY, &[a]),
        terms(e, 5, 10, None, T0, &[a]),
        terms(e, 5, 10, None, T0 + 400 * DAY, &[a]),
        terms(e, 5, 10, None, T0 + DAY, &[]),
        terms(e, 5, 10, None, T0 + DAY, &[a, a]),
        terms(e, 5, 10, None, T0 + DAY, &[&f.acct.address]),
    ] {
        fails(f.acct.try_create_grant(&f.research, &PERIOD, &T0, &bad), Error::InvalidPolicy);
    }
    let ok = terms(e, 5, 10, None, T0 + DAY, &[a]);
    fails(f.acct.try_create_grant(&f.owner, &PERIOD, &T0, &ok), Error::InvalidPolicy);
    fails(f.acct.try_create_grant(&f.research, &30, &T0, &ok), Error::InvalidPolicy);
    let many: std::vec::Vec<Address> = (0..=MAX_RECIPIENTS).map(|_| Address::generate(e)).collect();
    let refs: std::vec::Vec<&Address> = many.iter().collect();
    fails(f.acct.try_create_grant(&f.research, &PERIOD, &T0, &terms(e, 5, 10, None, T0 + DAY, &refs)), Error::InvalidPolicy);
}

#[test]
fn active_grants_are_bounded_and_ids_never_reused() {
    let f = setup();
    let t = terms(&f.env, 1, 1, None, T0 + DAY, &[&f.vendor_a]);
    for _ in 2..MAX_ACTIVE_GRANTS {
        f.acct.create_grant(&Address::generate(&f.env), &PERIOD, &T0, &t);
    }
    fails(f.acct.try_create_grant(&Address::generate(&f.env), &PERIOD, &T0, &t), Error::TooManyGrants);
    f.acct.revoke_grant(&2, &1);
    assert_eq!(f.acct.create_grant(&Address::generate(&f.env), &PERIOD, &T0, &t), MAX_ACTIVE_GRANTS + 1);
}

// ----- Delegated payments -----

#[test]
fn delegate_pays_an_approved_vendor_with_only_its_own_signature() {
    let f = setup();
    let args = (1u32, 1u32, 1u32, 1u64, id(&f.env, 1), f.vendor_a.clone(), 5i128, T0 + 600).into_val(&f.env);
    only(&f, &f.cloud, "delegate_pay", args);
    f.acct.delegate_pay(&1, &1, &1, &1, &id(&f.env, 1), &f.vendor_a, &5, &(T0 + 600));
    assert!(!f.env.events().all().events().is_empty(), "payment must emit a receipt event");
    assert_eq!((f.token.balance(&f.vendor_a), f.acct.get_balance()), (5, 95));
    let g = f.acct.get_grant(&1).unwrap();
    assert_eq!((g.window_spent, g.lifetime_spent, g.next_sequence), (5, 5, 2));
    assert_eq!(f.acct.get_account().window_spent, 5);
}

#[test]
fn signature_binds_amount_recipient_and_sequence() {
    let f = setup();
    let signed = (1u32, 1u32, 1u32, 1u64, id(&f.env, 1), f.vendor_a.clone(), 2i128, T0 + 600);
    // Signed for 2 to vendor A: changing the amount, recipient or sequence is not authorized.
    only(&f, &f.cloud, "delegate_pay", signed.clone().into_val(&f.env));
    assert!(f.acct.try_delegate_pay(&1, &1, &1, &1, &id(&f.env, 1), &f.vendor_a, &5, &(T0 + 600)).is_err());
    only(&f, &f.cloud, "delegate_pay", signed.clone().into_val(&f.env));
    assert!(f.acct.try_delegate_pay(&1, &1, &1, &1, &id(&f.env, 1), &f.vendor_b, &2, &(T0 + 600)).is_err());
    only(&f, &f.cloud, "delegate_pay", signed.into_val(&f.env));
    assert!(f.acct.try_delegate_pay(&1, &1, &1, &2, &id(&f.env, 1), &f.vendor_a, &2, &(T0 + 600)).is_err());
    // Another grant's delegate cannot spend from this grant.
    only(&f, &f.research, "delegate_pay", (1u32, 1u32, 1u32, 1u64, id(&f.env, 1), f.vendor_a.clone(), 2i128, T0 + 600).into_val(&f.env));
    assert!(f.acct.try_delegate_pay(&1, &1, &1, &1, &id(&f.env, 1), &f.vendor_a, &2, &(T0 + 600)).is_err());
    assert_eq!((f.acct.get_balance(), spent(&f, 1)), (100, 0));
}

#[test]
fn every_rule_rejects_and_leaves_state_unchanged() {
    let f = setup();
    assert_eq!(pay(&f, 1, &f.vendor_b, 1), Err(Error::RecipientNotAllowed));
    assert_eq!(pay(&f, 1, &f.vendor_a, 0), Err(Error::InvalidAmount));
    assert_eq!(pay(&f, 1, &f.vendor_a, -3), Err(Error::InvalidAmount));
    assert_eq!(pay(&f, 1, &f.vendor_a, 6), Err(Error::PerPaymentLimit));
    fails(f.acct.try_delegate_pay(&9, &1, &1, &1, &id(&f.env, 1), &f.vendor_a, &1, &(T0 + 600)), Error::GrantNotFound);
    assert_eq!((f.acct.get_balance(), spent(&f, 1), f.acct.get_grant(&1).unwrap().next_sequence), (100, 0, 1));
}

#[test]
fn period_cap_and_exact_window_reset() {
    let f = setup();
    for _ in 0..4 {
        pay(&f, 1, &f.vendor_a, 5).unwrap();
    }
    assert_eq!(pay(&f, 1, &f.vendor_a, 1), Err(Error::PeriodLimit));
    f.env.ledger().set_timestamp(T0 + PERIOD - 1);
    assert_eq!(pay(&f, 1, &f.vendor_a, 1), Err(Error::PeriodLimit));
    f.env.ledger().set_timestamp(T0 + PERIOD);
    pay(&f, 1, &f.vendor_a, 5).unwrap();
    assert_eq!(spent(&f, 1), 5);
    assert_eq!(f.acct.get_grant(&1).unwrap().lifetime_spent, 25);
}

#[test]
fn lifetime_cap() {
    let f = setup();
    f.acct.update_grant(&1, &1, &terms(&f.env, 5, 20, Some(7), T0 + 90 * DAY, &[&f.vendor_a]));
    pay(&f, 1, &f.vendor_a, 5).unwrap();
    assert_eq!(pay(&f, 1, &f.vendor_a, 3), Err(Error::LifetimeLimit));
    pay(&f, 1, &f.vendor_a, 2).unwrap();
}

#[test]
fn grants_share_the_account_cap_but_not_each_others() {
    let f = setup();
    for _ in 0..4 {
        pay(&f, 1, &f.vendor_a, 5).unwrap();
    }
    // Research has its own 10, but only 5 remain under the account's 25.
    for _ in 0..2 {
        pay(&f, 2, &f.vendor_b, 2).unwrap();
    }
    assert_eq!(pay(&f, 2, &f.vendor_b, 2), Err(Error::AccountPeriodLimit));
    pay(&f, 2, &f.vendor_b, 1).unwrap();
    assert_eq!((spent(&f, 1), spent(&f, 2), f.acct.get_account().window_spent), (20, 5, 25));
}

#[test]
fn protected_floor_and_real_balance() {
    let f = setup();
    f.acct.owner_withdraw(&92);
    // 8 left, floor 5: only 3 is spendable by delegates.
    assert_eq!(f.acct.get_account().spendable, 3);
    assert_eq!(pay(&f, 1, &f.vendor_a, 4), Err(Error::ProtectedBalance));
    pay(&f, 1, &f.vendor_a, 3).unwrap();
    f.acct.set_account_policy(&1, &false, &0, &Some(25));
    f.acct.owner_withdraw(&3);
    // 2 left and no floor: 5 is more than the account holds.
    assert_eq!(pay(&f, 1, &f.vendor_a, 5), Err(Error::InsufficientFunds));
}

#[test]
fn replay_and_stale_revisions_are_rejected() {
    let f = setup();
    let args = (1u32, 1u32, 1u32, 1u64, id(&f.env, 1), f.vendor_a.clone(), 1i128, T0 + 600);
    f.acct.delegate_pay(&args.0, &args.1, &args.2, &args.3, &args.4, &args.5, &args.6, &args.7);
    fails(f.acct.try_delegate_pay(&args.0, &args.1, &args.2, &args.3, &args.4, &args.5, &args.6, &args.7), Error::StaleSequence);
    // A payment signed before a policy change cannot run after it.
    f.acct.update_grant(&1, &1, &terms(&f.env, 5, 20, None, T0 + 90 * DAY, &[&f.vendor_a]));
    fails(f.acct.try_delegate_pay(&1, &1, &1, &2, &id(&f.env, 2), &f.vendor_a, &1, &(T0 + 600)), Error::StalePolicy);
    f.acct.set_account_policy(&1, &false, &5, &Some(25));
    fails(f.acct.try_delegate_pay(&1, &2, &1, &2, &id(&f.env, 2), &f.vendor_a, &1, &(T0 + 600)), Error::StalePolicy);
    f.acct.delegate_pay(&1, &2, &2, &2, &id(&f.env, 2), &f.vendor_a, &1, &(T0 + 600));
}

#[test]
fn editing_a_grant_never_resets_its_spend() {
    let f = setup();
    pay(&f, 1, &f.vendor_a, 5).unwrap();
    pay(&f, 1, &f.vendor_a, 5).unwrap();
    f.acct.update_grant(&1, &1, &terms(&f.env, 5, 8, None, T0 + 90 * DAY, &[&f.vendor_a]));
    assert_eq!(spent(&f, 1), 10);
    assert_eq!(pay(&f, 1, &f.vendor_a, 1), Err(Error::PeriodLimit));
    f.acct.update_grant(&1, &2, &terms(&f.env, 5, 20, None, T0 + 90 * DAY, &[&f.vendor_a]));
    assert_eq!(spent(&f, 1), 10);
    pay(&f, 1, &f.vendor_a, 5).unwrap();
}

#[test]
fn time_bounds_on_grant_and_request() {
    let f = setup();
    let later = f.acct.create_grant(&Address::generate(&f.env), &PERIOD, &(T0 + DAY), &terms(&f.env, 5, 5, None, T0 + 2 * DAY, &[&f.vendor_a]));
    assert_eq!(pay(&f, later, &f.vendor_a, 1), Err(Error::GrantNotYetValid));
    let g = f.acct.get_grant(&1).unwrap();
    fails(f.acct.try_delegate_pay(&1, &1, &1, &g.next_sequence, &id(&f.env, 1), &f.vendor_a, &1, &T0), Error::RequestExpired);
    f.env.ledger().set_timestamp(T0 + 90 * DAY);
    assert_eq!(pay(&f, 1, &f.vendor_a, 1), Err(Error::GrantExpired));
}

#[test]
fn revoke_is_permanent_and_pause_stops_only_delegates() {
    let f = setup();
    f.acct.revoke_grant(&1, &1);
    assert_eq!(pay(&f, 1, &f.vendor_a, 1), Err(Error::GrantRevoked));
    let g = f.acct.get_grant(&1).unwrap();
    assert_eq!((g.grant.status, g.grant.revision), (GrantStatus::Revoked, 2));
    fails(f.acct.try_update_grant(&1, &2, &terms(&f.env, 5, 20, None, T0 + DAY, &[&f.vendor_a])), Error::GrantRevoked);
    f.acct.set_account_policy(&1, &true, &5, &Some(25));
    assert_eq!(pay(&f, 2, &f.vendor_b, 1), Err(Error::AccountPaused));
    f.acct.owner_withdraw(&100);
    assert_eq!(f.token.balance(&f.owner), 1000);
}

#[test]
fn failed_transfer_rolls_back_the_counters() {
    let f = setup();
    // Freeze the vendor's balance: the token refuses the transfer, so the payment must leave no trace.
    f.sac.set_authorized(&f.vendor_a, &false);
    assert!(f.acct.try_delegate_pay(&1, &1, &1, &1, &id(&f.env, 1), &f.vendor_a, &5, &(T0 + 600)).is_err());
    let g = f.acct.get_grant(&1).unwrap();
    assert_eq!((g.window_spent, g.next_sequence, f.acct.get_account().window_spent, f.acct.get_balance()), (0, 1, 0, 100));
}

#[test]
fn preview_matches_payment() {
    let f = setup();
    assert_eq!(f.acct.preview_payment(&1, &1, &1, &1, &f.vendor_a, &5, &(T0 + 600)), 0);
    assert_eq!(f.acct.preview_payment(&1, &1, &1, &1, &f.vendor_b, &5, &(T0 + 600)), Error::RecipientNotAllowed as u32);
    assert_eq!(f.acct.preview_payment(&1, &1, &1, &1, &f.vendor_a, &6, &(T0 + 600)), Error::PerPaymentLimit as u32);
    assert_eq!(f.acct.preview_payment(&1, &1, &1, &2, &f.vendor_a, &5, &(T0 + 600)), Error::StaleSequence as u32);
    // Previewing changes nothing.
    assert_eq!((spent(&f, 1), f.acct.get_grant(&1).unwrap().next_sequence), (0, 1));
}

// ----- Liquidity intents -----

/// The owner opens an intent for `target` to `to` under `grant` (or owner-only), due in 10 minutes.
fn open(f: &Fixture, n: u8, to: &Address, target: i128, grant: Option<u32>) -> Result<u64, Error> {
    let rev = grant.map(|g| f.acct.get_grant(&g).unwrap().grant.revision).unwrap_or(0);
    let expires = f.env.ledger().timestamp() + 600;
    match f.acct.try_open_intent(&f.owner, &id(&f.env, 100 + n), to, &target, &expires, &grant, &rev, &f.acct.get_policy().revision) {
        Ok(Ok(i)) => Ok(i),
        Err(Ok(e)) => Err(Error::try_from(e).unwrap()),
        other => panic!("unexpected {other:?}"),
    }
}

fn state(f: &Fixture, intent: u64) -> (IntentState, i128) {
    let i = f.acct.get_intent(&intent).unwrap().intent;
    (i.state, i.reserved)
}

#[test]
fn demo_two_reserved_three_deposited_then_the_delegate_settles_once() {
    let f = setup();
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    // Opening commits the whole target against the budgets but moves no cash.
    let g = f.acct.get_grant(&1).unwrap();
    assert_eq!((g.window_spent, g.window_committed, f.acct.get_account().window_committed), (0, 5, 5));
    f.acct.reserve_cash(&f.owner, &i, &2, &id(&f.env, 7));
    assert_eq!(f.acct.preview_settlement(&i), Error::NotFullyFunded as u32);
    fails(f.acct.try_settle_intent(&f.cloud, &i), Error::NotFullyFunded);
    assert_eq!((state(&f, i), f.token.balance(&f.vendor_a)), ((IntentState::Open, 2), 0));

    f.acct.deposit_for_intent(&i, &3, &id(&f.env, 8));
    assert_eq!((f.token.balance(&f.owner), f.acct.get_balance(), f.acct.get_account().reserved), (897, 103, 5));
    assert_eq!(f.acct.preview_settlement(&i), 0);

    // The delegate's own signature is the only one asked for.
    only(&f, &f.cloud, "settle_intent", (f.cloud.clone(), i).into_val(&f.env));
    f.acct.settle_intent(&f.cloud, &i);
    assert!(!f.env.events().all().events().is_empty(), "settlement must emit a receipt event");
    assert_eq!((f.token.balance(&f.vendor_a), f.acct.get_balance(), f.acct.get_account().reserved), (5, 98, 0));
    assert_eq!(state(&f, i), (IntentState::Settled, 0));
    let g = f.acct.get_grant(&1).unwrap();
    assert_eq!((g.window_spent, g.window_committed, g.lifetime_spent, g.lifetime_committed), (5, 0, 5, 0));
    let a = f.acct.get_account();
    assert_eq!((a.window_spent, a.window_committed, a.active_intents), (5, 0, 0));

    // Replay: the intent is closed, nothing moves.
    f.env.mock_all_auths();
    fails(f.acct.try_settle_intent(&f.cloud, &i), Error::IntentClosed);
    fails(f.acct.try_cancel_intent(&i), Error::IntentClosed);
    assert_eq!((f.token.balance(&f.vendor_a), f.acct.get_balance()), (5, 98));
}

#[test]
fn a_digest_opens_one_intent_only() {
    let f = setup();
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    assert_eq!(f.acct.intent_by_digest(&id(&f.env, 101)), Some(i));
    assert_eq!(open(&f, 1, &f.vendor_a, 1, Some(1)), Err(Error::DuplicateIntent));
    assert_eq!(f.acct.get_account().next_intent_id, 2);
}

#[test]
fn reserved_cash_belongs_to_one_intent() {
    let f = setup();
    f.acct.owner_withdraw(&90);
    let a = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    let b = open(&f, 2, &f.vendor_a, 5, Some(1)).unwrap();
    let c = open(&f, 3, &f.vendor_b, 1, None).unwrap();
    fails(f.acct.try_reserve_cash(&f.owner, &a, &6, &id(&f.env, 7)), Error::OverReserve);
    f.acct.reserve_cash(&f.owner, &a, &5, &id(&f.env, 7));
    f.acct.reserve_cash(&f.owner, &b, &5, &id(&f.env, 7));
    // All 10 is held: a third intent, the owner's withdrawal and an owner payment all find no free cash.
    fails(f.acct.try_reserve_cash(&f.owner, &c, &1, &id(&f.env, 7)), Error::InsufficientFreeCash);
    fails(f.acct.try_owner_withdraw(&1), Error::InsufficientFreeCash);
    fails(f.acct.try_owner_pay(&f.vendor_b, &1, &id(&f.env, 9)), Error::InsufficientFreeCash);
    fails(f.acct.try_owner_withdraw(&11), Error::InsufficientFunds);
    // Cancelling returns the reservation and the commitment.
    f.acct.cancel_intent(&a);
    assert_eq!(state(&f, a), (IntentState::Canceled, 0));
    assert_eq!((f.acct.get_account().reserved, f.acct.get_grant(&1).unwrap().window_committed), (5, 5));
    f.acct.owner_withdraw(&5);
    assert_eq!(f.acct.get_balance(), 5);
}

#[test]
fn delegates_cannot_spend_or_reserve_held_cash_or_the_floor() {
    let f = setup();
    f.acct.owner_withdraw(&90);
    assert_eq!(pay(&f, 1, &f.vendor_a, 1), Ok(()));
    // 9 left, floor 5: the delegate may reserve 4 for its own intent, not 5.
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    fails(f.acct.try_reserve_cash(&f.cloud, &i, &5, &id(&f.env, 7)), Error::InsufficientFreeCash);
    f.acct.reserve_cash(&f.cloud, &i, &4, &id(&f.env, 7));
    // Another grant's delegate cannot reserve for it, and the held 4 is out of reach of payments.
    fails(f.acct.try_reserve_cash(&f.research, &i, &1, &id(&f.env, 7)), Error::Unauthorized);
    assert_eq!(pay(&f, 2, &f.vendor_b, 1), Err(Error::ProtectedBalance));
    assert_eq!(f.acct.get_account().spendable, 0);
    // Topped up by the owner, it settles and leaves exactly the floor.
    f.acct.reserve_cash(&f.owner, &i, &1, &id(&f.env, 7));
    fails(f.acct.try_settle_intent(&f.cloud, &i), Error::ProtectedBalance);
    f.acct.deposit(&f.owner, &1, &id(&f.env, 9));
    f.acct.settle_intent(&f.cloud, &i);
    assert_eq!((f.acct.get_balance(), f.token.balance(&f.vendor_a)), (5, 6));
}

#[test]
fn commitments_count_against_every_cap() {
    let f = setup();
    for n in 1..=4 {
        open(&f, n, &f.vendor_a, 5, Some(1)).unwrap();
    }
    // Grant 1 has committed its 20 for the window: no fifth intent, no direct payment either.
    assert_eq!(open(&f, 5, &f.vendor_a, 1, Some(1)), Err(Error::PeriodLimit));
    assert_eq!(pay(&f, 1, &f.vendor_a, 1), Err(Error::PeriodLimit));
    // The account cap is 25, so grant 2 has 5 left of it.
    assert_eq!(pay(&f, 2, &f.vendor_b, 2), Ok(()));
    open(&f, 6, &f.vendor_b, 2, Some(2)).unwrap();
    assert_eq!(open(&f, 7, &f.vendor_b, 2, Some(2)), Err(Error::AccountPeriodLimit));
    assert_eq!(open(&f, 8, &f.vendor_a, 6, Some(1)), Err(Error::PerPaymentLimit));
    assert_eq!(open(&f, 9, &f.vendor_b, 1, Some(1)), Err(Error::RecipientNotAllowed));
    f.acct.cancel_intent(&1);
    assert_eq!(pay(&f, 1, &f.vendor_a, 1), Ok(()));
}

#[test]
fn revoking_the_grant_stops_settlement_and_frees_the_cash() {
    let f = setup();
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    f.acct.reserve_cash(&f.owner, &i, &5, &id(&f.env, 7));
    fails(f.acct.try_release_intent(&i), Error::NotReleasable);
    f.acct.revoke_grant(&1, &1);
    assert_eq!(f.acct.preview_settlement(&i), Error::GrantRevoked as u32);
    fails(f.acct.try_settle_intent(&f.cloud, &i), Error::GrantRevoked);
    // Anyone may release it, with no signature at all.
    f.env.mock_auths(&[]);
    f.acct.release_intent(&i);
    assert_eq!(state(&f, i), (IntentState::Released, 0));
    assert_eq!((f.acct.get_account().reserved, f.acct.get_balance(), f.token.balance(&f.vendor_a)), (0, 100, 0));
}

#[test]
fn any_policy_change_makes_open_delegated_intents_stale() {
    let f = setup();
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    let mine = open(&f, 2, &f.vendor_b, 5, None).unwrap();
    f.acct.reserve_cash(&f.owner, &i, &5, &id(&f.env, 7));
    f.acct.reserve_cash(&f.owner, &mine, &5, &id(&f.env, 7));
    f.acct.set_account_policy(&1, &false, &5, &Some(25));
    fails(f.acct.try_settle_intent(&f.cloud, &i), Error::StalePolicy);
    f.acct.release_intent(&i);
    assert_eq!(f.acct.get_account().window_committed, 0);
    // An owner-only intent follows the owner, not the policy.
    fails(f.acct.try_release_intent(&mine), Error::NotReleasable);
    f.acct.settle_intent(&f.owner, &mine);
    assert_eq!(f.token.balance(&f.vendor_b), 5);
}

#[test]
fn only_the_intents_settler_may_settle_it() {
    let f = setup();
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    let mine = open(&f, 2, &f.vendor_b, 2, None).unwrap();
    f.acct.reserve_cash(&f.owner, &i, &5, &id(&f.env, 7));
    f.acct.reserve_cash(&f.owner, &mine, &2, &id(&f.env, 7));
    fails(f.acct.try_settle_intent(&f.research, &i), Error::Unauthorized);
    fails(f.acct.try_settle_intent(&f.owner, &i), Error::Unauthorized);
    fails(f.acct.try_settle_intent(&f.cloud, &mine), Error::Unauthorized);
    // Without the settler's signature the call does not run.
    only(&f, &f.research, "settle_intent", (f.cloud.clone(), i).into_val(&f.env));
    assert!(f.acct.try_settle_intent(&f.cloud, &i).is_err());
    // A delegate may not open an owner-only intent or one under another grant.
    f.env.mock_all_auths();
    let rev = f.acct.get_policy().revision;
    fails(f.acct.try_open_intent(&f.cloud, &id(&f.env, 50), &f.vendor_a, &1, &(T0 + 600), &None, &0, &rev), Error::Unauthorized);
    fails(f.acct.try_open_intent(&f.cloud, &id(&f.env, 51), &f.vendor_b, &1, &(T0 + 600), &Some(2), &1, &rev), Error::Unauthorized);
    assert_eq!((state(&f, i), state(&f, mine)), ((IntentState::Open, 5), (IntentState::Open, 2)));
}

#[test]
fn intents_expire_inside_the_windows_and_release_after() {
    let f = setup();
    let rev = f.acct.get_policy().revision;
    fails(f.acct.try_open_intent(&f.owner, &id(&f.env, 50), &f.vendor_a, &5, &(T0 + PERIOD + 1), &Some(1), &1, &rev), Error::ExpiryTooLate);
    fails(f.acct.try_open_intent(&f.owner, &id(&f.env, 51), &f.vendor_a, &5, &T0, &Some(1), &1, &rev), Error::IntentExpired);
    fails(f.acct.try_open_intent(&f.owner, &id(&f.env, 52), &f.owner, &5, &(T0 + 600), &None, &0, &rev), Error::InvalidPolicy);
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    f.acct.reserve_cash(&f.owner, &i, &3, &id(&f.env, 7));
    f.env.ledger().set_timestamp(T0 + 600);
    fails(f.acct.try_reserve_cash(&f.owner, &i, &2, &id(&f.env, 7)), Error::IntentExpired);
    fails(f.acct.try_deposit_for_intent(&i, &2, &id(&f.env, 7)), Error::IntentExpired);
    fails(f.acct.try_settle_intent(&f.cloud, &i), Error::IntentExpired);
    f.acct.release_intent(&i);
    assert_eq!(state(&f, i), (IntentState::Released, 0));
    assert_eq!((f.acct.get_account().reserved, f.acct.get_grant(&1).unwrap().window_committed, f.token.balance(&f.owner)), (0, 0, 900));
}

#[test]
fn failed_settlement_transfer_leaves_the_intent_funded() {
    let f = setup();
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    f.acct.reserve_cash(&f.owner, &i, &5, &id(&f.env, 7));
    f.sac.set_authorized(&f.vendor_a, &false);
    assert!(f.acct.try_settle_intent(&f.cloud, &i).is_err());
    assert_eq!(state(&f, i), (IntentState::Open, 5));
    let g = f.acct.get_grant(&1).unwrap();
    assert_eq!((g.window_spent, g.window_committed, f.acct.get_account().reserved, f.acct.get_balance()), (0, 5, 5, 100));
    f.sac.set_authorized(&f.vendor_a, &true);
    f.acct.settle_intent(&f.cloud, &i);
    assert_eq!(f.token.balance(&f.vendor_a), 5);
}

#[test]
fn deposit_is_refused_before_any_token_moves() {
    let f = setup();
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    fails(f.acct.try_deposit_for_intent(&i, &6, &id(&f.env, 7)), Error::OverReserve);
    fails(f.acct.try_deposit_for_intent(&99, &1, &id(&f.env, 7)), Error::IntentNotFound);
    f.acct.cancel_intent(&i);
    fails(f.acct.try_deposit_for_intent(&i, &1, &id(&f.env, 7)), Error::IntentClosed);
    assert_eq!((f.token.balance(&f.owner), f.acct.get_balance()), (900, 100));
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(24))]
    /// Whatever the sequence of attempts and clock moves, no window ever exceeds its caps and the
    /// account's balance only ever falls by what was paid.
    #[test]
    fn caps_hold_under_any_sequence(steps in proptest::collection::vec((0u32..2, 1i128..7, 0u64..(12 * DAY)), 1..30)) {
        let f = setup();
        let mut paid = 0i128;
        let mut window_paid: std::collections::BTreeMap<(u32, u64), i128> = Default::default();
        let mut account_paid: std::collections::BTreeMap<u64, i128> = Default::default();
        for (g, amount, advance) in steps {
            let now = f.env.ledger().timestamp() + advance;
            f.env.ledger().set_timestamp(now);
            let grant = g + 1;
            let recipient = if grant == 1 { &f.vendor_a } else { &f.vendor_b };
            if pay(&f, grant, recipient, amount).is_ok() {
                paid += amount;
                let w = (now - T0) / PERIOD;
                *window_paid.entry((grant, w)).or_default() += amount;
                *account_paid.entry(w).or_default() += amount;
            }
        }
        for ((grant, _), total) in window_paid {
            let cap = if grant == 1 { 20 } else { 10 };
            prop_assert!(total <= cap);
        }
        for total in account_paid.values() {
            prop_assert!(*total <= 25);
        }
        prop_assert_eq!(f.acct.get_balance(), 100 - paid);
        prop_assert!(f.acct.get_balance() >= 5);
    }
}

#[test]
fn recipients_list_bounds_hold() {
    let f = setup();
    let t = terms(&f.env, 1, 1, None, T0 + DAY, &[&f.vendor_a, &f.vendor_b]);
    f.acct.update_grant(&2, &1, &t);
    pay(&f, 2, &f.vendor_a, 1).unwrap();
    let _ = vec![&f.env, f.cloud.clone()];
}

// ----- Grant action flags -----

/// Opens an intent signed by the grant's delegate rather than the owner.
fn delegate_open(f: &Fixture, n: u8, delegate: &Address, to: &Address, target: i128, grant: u32) -> Result<u64, Error> {
    let rev = f.acct.get_grant(&grant).unwrap().grant.revision;
    let expires = f.env.ledger().timestamp() + 600;
    match f.acct.try_open_intent(delegate, &id(&f.env, 150 + n), to, &target, &expires, &Some(grant), &rev, &f.acct.get_policy().revision) {
        Ok(Ok(i)) => Ok(i),
        Err(Ok(e)) => Err(Error::try_from(e).unwrap()),
        other => panic!("unexpected {other:?}"),
    }
}

fn with_actions(f: &Fixture, grant: u32, actions: u32) {
    let g = f.acct.get_grant(&grant).unwrap().grant;
    let mut t = g.terms.clone();
    t.actions = actions;
    f.acct.update_grant(&grant, &g.revision, &t);
}

#[test]
fn the_agent_opens_reserves_and_settles_only_with_each_flag() {
    let f = setup();
    // The autonomous run: the delegate opens, reserves free cash, and settles, with no owner signature.
    let i = delegate_open(&f, 1, &f.cloud, &f.vendor_a, 5, 1).unwrap();
    only(&f, &f.cloud, "reserve_cash", (f.cloud.clone(), i, 5i128, id(&f.env, 9)).into_val(&f.env));
    f.acct.reserve_cash(&f.cloud, &i, &5, &id(&f.env, 9));
    only(&f, &f.cloud, "settle_intent", (f.cloud.clone(), i).into_val(&f.env));
    f.acct.settle_intent(&f.cloud, &i);
    assert_eq!((state(&f, i), f.token.balance(&f.vendor_a)), ((IntentState::Settled, 0), 5));
    f.env.mock_all_auths();

    // Without OPEN the delegate cannot open; the owner still can, for a grant that may settle.
    with_actions(&f, 1, ACT_RESERVE | ACT_SETTLE);
    assert_eq!(delegate_open(&f, 2, &f.cloud, &f.vendor_a, 5, 1), Err(Error::ActionNotAllowed));
    let j = open(&f, 3, &f.vendor_a, 5, Some(1)).unwrap();

    // Without RESERVE the delegate cannot hold cash; the owner still can. Editing the grant made
    // `j` stale, so open a fresh one under the new revision.
    with_actions(&f, 1, ACT_SETTLE);
    let k = open(&f, 4, &f.vendor_a, 5, Some(1)).unwrap();
    fails(f.acct.try_reserve_cash(&f.cloud, &k, &5, &id(&f.env, 10)), Error::ActionNotAllowed);
    f.acct.reserve_cash(&f.owner, &k, &5, &id(&f.env, 10));
    f.acct.settle_intent(&f.cloud, &k);
    assert_eq!(state(&f, k).0, IntentState::Settled);
    assert_eq!(f.acct.preview_settlement(&j), Error::StalePolicy as u32);

    // An intent may only name a grant that can settle it, even when the owner opens it.
    with_actions(&f, 1, ACT_OPEN | ACT_RESERVE);
    assert_eq!(open(&f, 5, &f.vendor_a, 5, Some(1)), Err(Error::ActionNotAllowed));
    assert_eq!(delegate_open(&f, 6, &f.cloud, &f.vendor_a, 5, 1), Err(Error::ActionNotAllowed));
}

#[test]
fn direct_payments_need_pay_and_grants_need_known_flags() {
    let f = setup();
    with_actions(&f, 2, ACT_OPEN | ACT_RESERVE | ACT_SETTLE);
    assert_eq!(pay(&f, 2, &f.vendor_b, 1), Err(Error::ActionNotAllowed));
    assert_eq!(f.acct.preview_payment(&2, &f.acct.get_grant(&2).unwrap().grant.revision, &f.acct.get_policy().revision, &1, &f.vendor_b, &1, &(T0 + 600)), Error::ActionNotAllowed as u32);
    with_actions(&f, 2, ACT_PAY);
    assert_eq!(pay(&f, 2, &f.vendor_b, 1), Ok(()));

    let g = f.acct.get_grant(&2).unwrap().grant;
    for bad in [0u32, ACT_ALL + 1, 1 << 31] {
        let mut t = g.terms.clone();
        t.actions = bad;
        fails(f.acct.try_update_grant(&2, &g.revision, &t), Error::InvalidPolicy);
    }
    let mut t = terms(&f.env, 1, 2, None, T0 + DAY, &[&f.vendor_b]);
    t.actions = 0;
    fails(f.acct.try_create_grant(&Address::generate(&f.env), &PERIOD, &T0, &t), Error::InvalidPolicy);
    assert_eq!(ACT_ALL, ACT_PAY | ACT_OPEN | ACT_RESERVE | ACT_SETTLE);
}

// ----- Storage lifetime (TTL) and archival -----

fn ttl(f: &Fixture, key: &crate::Key) -> u32 {
    use soroban_sdk::testutils::storage::Persistent as _;
    f.env.as_contract(&f.acct.address, || f.env.storage().persistent().get_ttl(key))
}
fn instance_ttl(f: &Fixture) -> u32 {
    use soroban_sdk::testutils::storage::Instance as _;
    f.env.as_contract(&f.acct.address, || f.env.storage().instance().get_ttl())
}
/// Ledgers pass; the clock is left alone so grants and intents stay inside their validity.
fn advance_ledgers(f: &Fixture, n: u32) {
    f.env.ledger().with_mut(|l| l.sequence_number += n);
}

#[test]
fn every_write_keeps_its_entries_alive_for_months() {
    let f = setup();
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    f.acct.reserve_cash(&f.owner, &i, &2, &id(&f.env, 7));
    for (name, key) in [("intent", crate::Key::Intent(i)), ("grant", crate::Key::Grant(1)), ("counter", crate::Key::Counter(1))] {
        assert!(ttl(&f, &key) >= crate::TTL_THRESHOLD, "{name} must outlive the renewal threshold");
    }
    assert_eq!(ttl(&f, &crate::Key::Intent(i)), crate::TTL_EXTEND_TO);
    assert!(instance_ttl(&f) >= crate::TTL_THRESHOLD);
}

#[test]
fn an_intent_touched_near_expiry_is_renewed() {
    let f = setup();
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    advance_ledgers(&f, crate::TTL_EXTEND_TO - crate::TTL_THRESHOLD + 10);
    assert!(ttl(&f, &crate::Key::Intent(i)) < crate::TTL_THRESHOLD);
    f.acct.reserve_cash(&f.owner, &i, &2, &id(&f.env, 7));
    assert_eq!(ttl(&f, &crate::Key::Intent(i)), crate::TTL_EXTEND_TO, "a write near expiry extends the intent again");
    assert!(instance_ttl(&f) >= crate::TTL_THRESHOLD, "and the account itself");
    // The renewed intent still settles normally.
    f.acct.deposit_for_intent(&i, &3, &id(&f.env, 8));
    f.acct.settle_intent(&f.cloud, &i);
    assert_eq!(f.token.balance(&f.vendor_a), 5);
}

#[test]
fn an_archived_account_comes_back_exactly_as_it_was() {
    let f = setup();
    let i = open(&f, 1, &f.vendor_a, 5, Some(1)).unwrap();
    f.acct.reserve_cash(&f.owner, &i, &5, &id(&f.env, 7));
    let account_before = f.token.balance(&f.acct.address);
    // Nothing touches the account for longer than its storage lives: every entry is archived.
    // Persistent Soroban state is never deleted; the next transaction that needs it restores it.
    advance_ledgers(&f, crate::TTL_EXTEND_TO + 1);
    assert_eq!(state(&f, i), (IntentState::Open, 5), "the intent and its reservation survive archival unchanged");
    assert_eq!(f.acct.get_balance(), account_before);
    // Restored, it settles exactly once for exactly its amount, and the replay is still refused.
    f.acct.settle_intent(&f.cloud, &i);
    assert_eq!(f.token.balance(&f.vendor_a), 5);
    fails(f.acct.try_settle_intent(&f.cloud, &i), Error::IntentClosed);
    assert_eq!(f.token.balance(&f.vendor_a), 5);
    assert_eq!(ttl(&f, &crate::Key::Intent(i)), crate::TTL_EXTEND_TO, "and is kept alive again");
}
