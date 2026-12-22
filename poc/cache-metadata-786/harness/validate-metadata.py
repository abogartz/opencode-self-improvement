from pathlib import Path
import json

MODES = "stable changed forced retry reload newrow compaction midturn marker synthetic synthetic-only queued reload-context".split()


def load(version, mode):
    return json.loads(Path(f"metadata-clean-{version}-{mode}.log").read_text())


checks = 0
for version in ["meta-loaded", "meta-local-head"]:
    for mode in MODES:
        result = load(version, mode)
        requests = result["requests"]
        deliveries = result["deliveries"]
        assert all(row.get("cacheHit") is True for row in requests[1:]), (version, mode, requests)
        assert not any(row["systemHasRelevance"] for row in deliveries), (version, mode)
        for delivery in deliveries:
            for message in delivery["messages"]:
                assert message["generatedParts"] <= 1, (version, mode, message)
        checks += 1

    deliveries = load(version, "midturn")["deliveries"]
    assert len({row["systemHash"] for row in deliveries}) == 1
    for delivery in deliveries[1:]:
        assert len(delivery["messages"]) == 3
        assert delivery["messages"][0]["epsilon"] is False
        assert delivery["messages"][2]["epsilon"] is True
        assert delivery["messages"][2]["relevance"] is True
    assert deliveries[1]["messages"] == deliveries[2]["messages"]

    for delivery in load(version, "synthetic-only")["deliveries"]:
        assert len(delivery["messages"]) == 1
        message = delivery["messages"][0]
        assert message["metadata"] == {}
        assert message["generatedParts"] == 0
        assert not message["relevance"]
        assert message["markerCount"] == 0

    message = load(version, "synthetic")["deliveries"][-1]["messages"][-1]
    assert message["metadata"] == {}
    assert message["generatedParts"] == 0
    assert not message["relevance"]

    message = load(version, "queued")["deliveries"][-1]["messages"][-1]
    assert message["epsilon"] and message["relevance"]
    assert message["generatedParts"] == 1
    checks += 5

for version in ["loaded", "local-head"]:
    for mode in ["changed", "newrow", "queued", "reload-context", "midturn"]:
        requests = load(version, mode)["requests"]
        assert requests[1].get("cacheHit") is False, (version, mode, requests)
        assert requests[1].get("cached") == 0, (version, mode, requests)
        checks += 1
    deliveries = load(version, "midturn")["deliveries"]
    assert deliveries[0]["systemHash"] != deliveries[1]["systemHash"]
    assert len({row["systemHash"] for row in deliveries[1:]}) == 1
    checks += 1

print(f"PASS: {checks} assertions across 4 versions and {len(MODES)} arms")
