import test from "node:test";
import assert from "node:assert/strict";
import { groupDevices } from "../kuutune_connecter/discovery.mjs";
import { createInventoryPublisher } from "../kuutune_connecter/cloud-inventory.mjs";
import { HomeAssistantProvider } from "../kuutune_connecter/home-assistant.mjs";

const id = "1".repeat(32), now = Date.parse("2027-01-01T00:00:00Z");
const config = { id: "mock", power: "humidifier.mock", humidifier_output: true,
    water_sensor: "binary_sensor.mock", water_low_state: "on" };
const sensor = { entity_id: config.water_sensor, id: "3".repeat(32), device_id: id, platform: "switchbot" };
function inventory(delta = 0, state = "on", links = [config], sensors = [sensor], stamp) {
    return groupDevices([{ id, name: "mock" }],
        [{ id: "2".repeat(32), entity_id: config.power, platform: "switchbot", device_id: id }, ...sensors],
        [{ entity_id: config.power, state: "on", attributes: { mode: "normal" } },
            { entity_id: sensor.entity_id, state, last_updated: stamp ?? new Date(now + delta).toISOString(),
              last_reported: new Date(now).toISOString() }], links, now);
}
const sample = (...args) => inventory(...args)[0].endpoints[0].water;

test("only recent last_updated and explicit polarity prove water status", () => {
    assert.equal(sample(-179999).low, true);
    assert.equal(sample(0, "on", [config], [sensor], "2027-01-01T09:00:00.000000+09:00").observedAt,
        new Date(now).toISOString());
    assert.equal(sample(0, "off").low, false);
    assert.equal(sample(0, "off", [{ ...config, water_low_state: "off" }]).low, true);
    for (const v of [sample(-180000), sample(1), sample(0, "unknown"), sample(0, "unavailable"),
        sample(0, "on", []), sample(0, "on", [config, config]), sample(0, "on", [config], [sensor, sensor]),
        sample(0, "on", [config], [{ ...sensor, disabled_by: "user" }]),
        sample(0, "on", [config], [{ ...sensor, device_id: "other" }]),
        sample(0, "on", [config], [sensor], "2027-01-01T00:00:00")]) assert.equal(v, undefined);
});

test("missing polarity, wrong sensor type and duplicate allocation are rejected", () => {
    for (const bad of [{ water_low_state: undefined }, { water_sensor: "switch.test" }, { humidifier_output: false }])
        assert.throws(() => new HomeAssistantProvider({ token: "mock", devices: [{ ...config, ...bad }] }));
    assert.throws(() => new HomeAssistantProvider({ token: "mock", devices: [config,
        { ...config, id: "other", power: "humidifier.other" }] }));
});

test("one inventory POST with no sensor identifier or separate query", async () => {
    for (const allowed of [true, false]) {
        let calls = 0;
        await createInventoryPublisher({ environment: "dev", id: "12345678-1234-1234-1234-123456789abc",
            secret: "0".repeat(64) }, async (_, request) => {
            calls++;
            assert.equal(request.method, "POST");
            const ep = JSON.parse(request.body)[0].endpoints[0];
            assert.deepEqual(ep.water, allowed ? { low: true, observedAt: new Date(now).toISOString() } : undefined);
            assert.doesNotMatch(request.body, /binary_sensor|last_updated/);
            return { status: 204 };
        }, new Set(allowed ? [config.power] : []))(inventory());
        assert.equal(calls, 1);
    }
});
