from __future__ import annotations

from crate_capture import contracts

from .helpers import Device, post_ok, wait_state


def test_upload_to_insert_end_to_end(client):
    cid, _, _ = post_ok(client)
    cap = wait_state(client, cid, "delivering")
    contracts.validate("capture", cap)
    d = Device(client)
    batch = d.poll()
    assert batch["lease"] == "inserter"
    [ev] = batch["events"]
    contracts.validate("event", ev)
    assert ev["capture_id"] == cid
    assert d.ack(ev["seq"]).status_code == 200
    assert wait_state(client, cid, "inserted")["level"] == "red"
