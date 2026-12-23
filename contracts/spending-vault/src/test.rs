extern crate std;

use proptest::prelude::*;
use soroban_sdk::{
    testutils::{storage::Instance as _, Address as _, IssuerFlags, Ledger as _, MockAuth, MockAuthInvoke},
    token::{StellarAssetClient, TokenClient},
    vec, Address, Env, IntoVal, InvokeError, Val, Vec,
};

use crate::{Error, SpendingVault, SpendingVaultClient, MAX_PERIOD_SECS, MIN_PERIOD_SECS};

const HOUR: u64 = 3600;
const T0: u64 = 1_000_000;

struct Fixture<'a> {
    env: Env,
    vault: SpendingVaultClient<'a>,
    token: TokenClient<'a>,
    sac: StellarAssetClient<'a>,
    owner: Address,
    delegate: Address,
    shop: Address,
}

/// Owner holds 1000, of which 100 is deposited; delegate may pay `shop` 30 per call, 50 per hour.
fn setup<'a>() -> Fixture<'a> {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().set_timestamp(T0);
    let asset = env.register_stellar_asset_contract_v2(Address::generate(&env));
    asset.issuer().set_flag(IssuerFlags::RevocableFlag);
    let token = TokenClient::new(&env, &asset.address());
    let sac = StellarAssetClient::new(&env, &asset.address());
    let (owner, delegate, shop) = (Address::generate(&env), Address::generate(&env), Address::generate(&env));
    sac.mint(&owner, &1000);
    let id = env.register(SpendingVault, (owner.clone(), asset.address()));
    let vault = SpendingVaultClient::new(&env, &id);
    vault.deposit(&100);
    vault.set_policy(&delegate, &30, &50, &HOUR, &(T0 + 100 * HOUR), &vec![&env, shop.clone()]);
    Fixture { env, vault, token, sac, owner, delegate, shop }
}

fn fails<T: std::fmt::Debug, E: std::fmt::Debug>(
    result: Result<Result<T, E>, Result<soroban_sdk::Error, InvokeError>>,
    expected: Error,
) {
    match result {
        Err(Ok(e)) => assert_eq!(e, soroban_sdk::Error::from_contract_error(expected as u32)),
        other => panic!("expected {expected:?}, got {other:?}"),
    }
}

/// Authorize exactly one call by one address, and nothing else.
fn only(f: &Fixture, who: &Address, fn_name: &str, args: Vec<Val>) {
    f.env.mock_auths(&[MockAuth {
        address: who,
        invoke: &MockAuthInvoke { contract: &f.vault.address, fn_name, args, sub_invokes: &[] },
    }]);
}

#[test]
fn constructor_pins_owner_and_token() {
    let f = setup();
    assert_eq!(f.vault.get_owner(), f.owner);
    assert_eq!(f.vault.get_token(), f.token.address);
}

#[test]
fn deposit_and_withdraw_move_real_tokens() {
    let f = setup();
    assert_eq!((f.vault.get_balance(), f.token.balance(&f.owner)), (100, 900));
    f.vault.owner_withdraw(&40);
    assert_eq!((f.vault.get_balance(), f.token.balance(&f.owner)), (60, 940));
    fails(f.vault.try_owner_withdraw(&61), Error::InsufficientBalance);
}

#[test]
fn rejects_non_positive_amounts() {
    let f = setup();
    for amount in [0, -1, i128::MIN] {
        fails(f.vault.try_deposit(&amount), Error::InvalidAmount);
        fails(f.vault.try_owner_withdraw(&amount), Error::InvalidAmount);
        fails(f.vault.try_delegate_pay(&f.shop, &amount), Error::InvalidAmount);
    }
    fails(f.vault.try_delegate_pay(&f.shop, &i128::MAX), Error::OverPerTxLimit);
}

#[test]
fn owner_functions_need_the_owner() {
    let f = setup();
    let e = &f.env;
    let stranger = Address::generate(e);
    for who in [&stranger, &f.delegate] {
        only(&f, who, "owner_withdraw", (1i128,).into_val(e));
        assert!(f.vault.try_owner_withdraw(&1).is_err());
        only(&f, who, "deposit", (1i128,).into_val(e));
        assert!(f.vault.try_deposit(&1).is_err());
        only(&f, who, "revoke_policy", ().into_val(e));
        assert!(f.vault.try_revoke_policy().is_err());
        only(&f, who, "set_delegate_paused", (true,).into_val(e));
        assert!(f.vault.try_set_delegate_paused(&true).is_err());
        let list = vec![e, who.clone()];
        only(&f, who, "set_policy", (who.clone(), 100i128, 100i128, HOUR, T0 + HOUR, list.clone()).into_val(e));
        assert!(f.vault.try_set_policy(who, &100, &100, &HOUR, &(T0 + HOUR), &list).is_err());
    }
    assert_eq!(f.vault.get_balance(), 100);
    assert_eq!(f.vault.get_policy().unwrap().delegate, f.delegate);
}

#[test]
fn only_the_delegate_can_pay() {
    let f = setup();
    let e = &f.env;
    for who in [&f.owner, &Address::generate(e)] {
        only(&f, who, "delegate_pay", (f.shop.clone(), 5i128).into_val(e));
        assert!(f.vault.try_delegate_pay(&f.shop, &5).is_err());
    }
    only(&f, &f.delegate, "delegate_pay", (f.shop.clone(), 5i128).into_val(e));
    f.vault.delegate_pay(&f.shop, &5);
    assert_eq!(f.token.balance(&f.shop), 5);
}

#[test]
fn enforces_recipient_and_limits() {
    let f = setup();
    fails(f.vault.try_delegate_pay(&Address::generate(&f.env), &1), Error::RecipientNotAllowed);
    fails(f.vault.try_delegate_pay(&f.shop, &31), Error::OverPerTxLimit);
    f.vault.delegate_pay(&f.shop, &30);
    f.vault.delegate_pay(&f.shop, &20);
    fails(f.vault.try_delegate_pay(&f.shop, &1), Error::OverPeriodLimit);
    assert_eq!((f.vault.get_spent(), f.token.balance(&f.shop)), (50, 50));
}

#[test]
fn window_boundaries_are_fixed() {
    let f = setup();
    f.env.ledger().set_timestamp(T0 + 10);
    f.vault.delegate_pay(&f.shop, &30); // window opens at T0 + 10
    f.vault.delegate_pay(&f.shop, &20);
    f.env.ledger().set_timestamp(T0 + 10 + HOUR - 1);
    fails(f.vault.try_delegate_pay(&f.shop, &1), Error::OverPeriodLimit);
    f.env.ledger().set_timestamp(T0 + 10 + HOUR);
    f.vault.delegate_pay(&f.shop, &30);
    // Later windows stay on the same grid rather than restarting at the next payment.
    f.env.ledger().set_timestamp(T0 + 10 + 3 * HOUR + 5);
    f.vault.delegate_pay(&f.shop, &10);
    f.env.ledger().set_timestamp(T0 + 10 + 4 * HOUR);
    assert_eq!(f.vault.get_spent(), 0);
}

#[test]
fn policy_edits_and_revocation_keep_the_counter() {
    let f = setup();
    let list = vec![&f.env, f.shop.clone()];
    f.vault.delegate_pay(&f.shop, &30);
    f.vault.delegate_pay(&f.shop, &20);

    f.vault.revoke_policy();
    fails(f.vault.try_delegate_pay(&f.shop, &1), Error::NoPolicy);
    assert_eq!(f.vault.get_spent(), 50);

    let other = Address::generate(&f.env);
    f.vault.set_policy(&other, &30, &50, &MIN_PERIOD_SECS, &(T0 + 100 * HOUR), &list);
    // New delegate and much shorter period, but the running hour is still spent.
    f.env.ledger().set_timestamp(T0 + HOUR - 1);
    fails(f.vault.try_delegate_pay(&f.shop, &1), Error::OverPeriodLimit);
    f.env.ledger().set_timestamp(T0 + HOUR);
    f.vault.delegate_pay(&f.shop, &30);
}

#[test]
fn pause_expiry_and_owner_exit() {
    let f = setup();
    f.vault.set_delegate_paused(&true);
    fails(f.vault.try_delegate_pay(&f.shop, &1), Error::Paused);
    f.vault.set_policy(&f.delegate, &30, &50, &HOUR, &(T0 + 10), &vec![&f.env, f.shop.clone()]);
    fails(f.vault.try_delegate_pay(&f.shop, &1), Error::Paused);
    f.vault.owner_withdraw(&10); // pause never blocks the owner

    f.vault.set_delegate_paused(&false);
    f.env.ledger().set_timestamp(T0 + 9);
    f.vault.delegate_pay(&f.shop, &1);
    f.env.ledger().set_timestamp(T0 + 10);
    fails(f.vault.try_delegate_pay(&f.shop, &1), Error::Expired);

    f.vault.revoke_policy();
    f.vault.owner_withdraw(&f.vault.get_balance());
    assert_eq!(f.vault.get_balance(), 0);
}

#[test]
fn rejects_invalid_policies() {
    let f = setup();
    let e = &f.env;
    let ok = vec![e, f.shop.clone()];
    let mut many = Vec::new(e);
    for _ in 0..11 {
        many.push_back(Address::generate(e));
    }
    let end = T0 + HOUR;
    let cases = [
        (0, 50, HOUR, end, ok.clone()),
        (51, 50, HOUR, end, ok.clone()),
        (1, 50, MIN_PERIOD_SECS - 1, end, ok.clone()),
        (1, 50, MAX_PERIOD_SECS + 1, end, ok.clone()),
        (1, 50, HOUR, T0, ok.clone()),
        (1, 50, HOUR, end, Vec::new(e)),
        (1, 50, HOUR, end, many),
        (1, 50, HOUR, end, vec![e, f.vault.address.clone()]),
    ];
    for (per_tx, per_period, period, expires, list) in cases {
        fails(f.vault.try_set_policy(&f.delegate, &per_tx, &per_period, &period, &expires, &list), Error::InvalidPolicy);
    }
}

#[test]
fn balance_limits_and_direct_transfers() {
    let f = setup();
    f.vault.owner_withdraw(&90);
    fails(f.vault.try_delegate_pay(&f.shop, &11), Error::InsufficientBalance);
    // Tokens sent straight to the contract count and are recoverable.
    f.token.transfer(&f.owner, &f.vault.address, &500);
    assert_eq!(f.vault.get_balance(), 510);
    f.vault.owner_withdraw(&510);
    assert_eq!(f.token.balance(&f.owner), 1000);
}

#[test]
fn failed_transfer_leaves_the_counter_untouched() {
    let f = setup();
    f.sac.set_authorized(&f.shop, &false);
    assert!(f.vault.try_delegate_pay(&f.shop, &30).is_err());
    assert_eq!((f.vault.get_spent(), f.vault.get_balance()), (0, 100));
}

#[test]
fn state_survives_a_long_gap() {
    let f = setup();
    f.vault.set_policy(&f.delegate, &30, &50, &MAX_PERIOD_SECS, &u64::MAX, &vec![&f.env, f.shop.clone()]);
    f.vault.delegate_pay(&f.shop, &30);
    let ttl = f.env.as_contract(&f.vault.address, || f.env.storage().instance().get_ttl());
    assert!(ttl >= 90 * 17_280 - 1);
    // Past the entry's TTL: the test host restores it, as the network does on restore.
    f.env.ledger().with_mut(|l| l.sequence_number += ttl + 1);
    assert_eq!(f.vault.get_owner(), f.owner);
    assert_eq!(f.vault.get_spent(), 30);
    fails(f.vault.try_delegate_pay(&f.shop, &30), Error::OverPeriodLimit);
}

#[test]
fn vaults_are_isolated() {
    let f = setup();
    let other_owner = Address::generate(&f.env);
    let other_id = f.env.register(SpendingVault, (other_owner.clone(), f.token.address.clone()));
    let other = SpendingVaultClient::new(&f.env, &other_id);
    assert_eq!(other.get_balance(), 0);
    only(&f, &f.owner, "owner_withdraw", (1i128,).into_val(&f.env));
    assert!(other.try_owner_withdraw(&1).is_err());
    assert!(other.try_delegate_pay(&f.shop, &1).is_err());
    assert_eq!(f.vault.get_balance(), 100);
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(64))]

    /// Under any mix of time, payments, revocations and new policies, no hour-long window anchored at
    /// the first payment ever pays out more than the largest quota in force.
    #[test]
    fn quota_cannot_be_reset(steps in prop::collection::vec((0u64..900, 1i128..=30, 0u8..6, MIN_PERIOD_SECS..=HOUR), 1..40)) {
        let f = setup();
        let list = vec![&f.env, f.shop.clone()];
        f.sac.mint(&f.vault.address, &100_000);
        f.vault.delegate_pay(&f.shop, &1); // opens a window at T0 lasting one hour
        let (mut now, mut paid) = (T0, 1i128);
        for (advance, amount, action, period) in steps {
            now += advance;
            if now >= T0 + HOUR { break; }
            f.env.ledger().set_timestamp(now);
            match action {
                0 => f.vault.revoke_policy(),
                1 => f.vault.set_policy(&f.delegate, &30, &50, &period, &(T0 + 100 * HOUR), &list),
                _ => if f.vault.try_delegate_pay(&f.shop, &amount).is_ok() { paid += amount; },
            }
            prop_assert!(paid <= 50);
            prop_assert_eq!(f.token.balance(&f.shop), paid);
        }
    }
}
