# F6b assurance (PR #102, branch team/f6b-lease @ f5a7286, merged with origin/main cc9447c)

## Verdict: SHIP WITH FOLLOW-UPS

No blocker. Server side behaves as specified on a real service. Duplicate-insert protection is only half done until F8/F14 act on `redelivery` (PR #104, not merged).

## Setup
Real `crate-capture serve`, temp HOME + library, `CRATE_CAPTURE_PORT=47897` (never 47823). Fake devices over HTTP, real clock, default config (TTL 30 s, renew 5 s, in-flight 60 s). Driver and log: `drive_f6b_integration.py` / `.log` in this folder.
Existing suite on the merge: `CRATE_CI=1 pytest -m "not slow and not mac"`: 1344 passed, 24 deselected.

## Results
| # | Scenario | Result | Evidence |
|---|---|---|---|
| 1 | 2 devices, 20 captures | pass | 20 executed, 20 unique, all `inserted`; sticky lease so only 1 device executed |
| 2a | 20 s op list + late ack | pass | B (polling as inserter) stayed observer, got 0; A ack 200 |
| 2b | 36 s op list (> TTL) + late ack | pass | B took the lease, got 0 events; A ack 200, capture `inserted` |
| 3 | Clean restart with release | pass | release -> B insert 0.15 s (parked B returns at once with the lease, repolls); fresh instance 0.06 s |
| 4 | kill -9 holder mid-op-list, 3 unacked | pass | B took lease 30.2 s after kill; the 3 captures came at 60.3 s, in order, all `redelivery: true`; B acks 200 |
| 4b | kill -9 parked holder | pass | takeover 33.1 s after kill (TTL + 5 s tick + 3 s poll) |
| 5 | Release while in flight | pass | B got it at once with `redelivery: true`; A late ack 409 NOT_LEASE_HOLDER; B ack 200 |
| 6 | Service restart in flight (SIGTERM and SIGKILL) | pass | A still holder; B observer, 0 events; A repoll gets same insert (no flag); A ack 200 |
| 7 | Release by non-holder | pass | none-held / observer / unknown: `released:false`; holder kept; repeat release false; bad content-type, uuid, JSON: 400; foreign Origin: 403 |
| 8 | Late ack after in-flight timeout | pass | B redelivery at 60.2 s (flag true); A ack 409; B ack 200 |
| 8b | Late ack at 62 s, nobody took it | info | A ack 200 (still bound); 409 only once another instance takes it |

(The first run of 3 failed on my driver: a parked poll returns at once with the lease change and no events; fixed to repoll. Product behaves as the plan says.)

## Unprotected until PR #104 (F8/F14 `redelivery` handling)
`device/` has no `redelivery` handling. The server now flags correctly, but the device inserts anyway, so a double track is still possible when:
1. The holder is kill -9 / crashes after inserting but before the ack (scenario 4 exactly): the second instance inserts again after 60 s.
2. Clean SIGTERM lands in the ack window: stop() aborts the ack, then releases; release unbinds at once and B re-inserts (scenario 5).
3. An ack cannot land within 60 s.
Before F6b the 60 s lease TTL gave similar exposure; F6b does not make it worse, and a clean restart is no longer a 100 s pause. Merge #104 before relying on this.

## Concerns
| Sev | Concern | Owner |
|---|---|---|
| Major (cross-feature, not F6b) | F8/F14 must ack `duplicate` on `redelivery: true` when a track exists (#104). Until then, duplicates above. Gate the release on #104. | F8/F14 dev, leader |
| Minor | After a crash the lease is taken at ~30 s but the in-flight capture and every later one wait until ~60 s (order kept on purpose). Real device recovery is 60 s+ after the crash, plus F8's observer check interval if it has dropped to observer. Document for users; consider shorter in-flight timeout later. | F6b/leader |
| Minor | N1 (from review.md, not retested live): after release the same instance retakes the lease, `delivered_at` stays NULL, so no 60 s protection if it then goes silent. Rare (shutdown only). Docstring at `events.py:12` still says "TTL, 20 s". | F6b dev |
| Minor | Parked poll returns immediately on a lease change with no events; clients must repoll (F8 does). Note in the F8 contract. | F6b dev |

## Acceptance criteria -> tests (from plan.md rev 2)
| Criterion | Test |
|---|---|
| Release by holder frees lease; next poll takes it, < 1 s | `test_release_by_holder_frees_lease_next_poll_takes_it`, `test_release_then_takeover_within_one_poll`; live scenario 3 |
| Release by non-holder / unknown / none is a no-op | `test_release_by_non_holder_is_noop`; live 7 |
| Release body validation, JSON content-type, bad uuid -> 400 | `test_release_bad_body_400`, `test_release_needs_json_content_type`; live 7 |
| TTL 30 s, `/status inserter.ttl_s` | `test_ttl_is_30s_and_status_reports_it`; `config.py` |
| Config rejects renew > TTL/2 | `test_config_rejects_renew_too_close_to_ttl` |
| Parked holder renews, keeps lease past TTL | `test_parked_holder_keeps_lease_past_ttl` |
| Released holder's parked poll does not retake | `test_released_holder_parked_poll_returns_and_does_not_retake` |
| Parked contender takes an expired lease | `test_parked_contender_takes_expired_lease_mid_poll` |
| Ack renews lease | `test_b1_ack_renews_lease` |
| Slow op list: no double insert, late ack OK | `test_b1_holder_slow_op_list_lease_expires_no_double_insert`; live 2a/2b |
| In-flight binding, order kept | `test_b1_bound_insert_blocks_later_inserts_order_kept`; live 4 |
| 60 s timeout redelivers with `redelivery: true`, late ack 409 | `test_b1_inflight_timeout_redelivers_with_flag`; live 8 |
| Unacked insert moves to new holder after release (flagged) | `test_unacked_insert_moves_to_new_holder_after_release`; live 5 |
| 2 devices, 20 captures, exactly 20 executed | `test_two_devices_race_exactly_20_inserts`; live 1 |
| Crash (no release) recovered within TTL | `test_crashed_holder_no_release_recovered_within_ttl`; live 4, 4b |
| Service restart keeps lease and in-flight binding | no automated test; live 6 only (gap, minor: add one) |
| F8 acts on `redelivery` | NOT covered: PR #104 |
