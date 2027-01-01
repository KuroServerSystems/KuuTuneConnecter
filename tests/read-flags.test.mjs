import test from "node:test";
import assert from "node:assert/strict";
import { groupDevices } from "../kuutune_connecter/discovery.mjs";
import { createInventoryPublisher } from "../kuutune_connecter/cloud-inventory.mjs";
import { haFlags, thermostatFlags } from "../kuutune_connecter/read-flags.mjs";

const settings = { environment: "dev", id: "12345678-1234-1234-1234-123456789abc", secret: "0".repeat(64) };
async function publish(devices) {
    let body;
    await createInventoryPublisher(settings, async (_, request) => {
        body = request.body;
        return { status: 204 };
    })(devices);
    return body;
}

test("unknown model, zero percent and no raw attributes or command permissions", async () => {
    const devices = groupDevices([{ id: "1".repeat(32), name: "mock" }],
        [{ id: "2".repeat(32), device_id: "1".repeat(32), entity_id: "fan.test", platform: "matter" }],
        [{ entity_id: "fan.test", state: "off", attributes: { percentage: 0, private: "hidden" } }]);
    const body = await publish(devices);
    assert.equal(JSON.parse(body)[0].endpoints[0].readFlags, 17);
    assert.doesNotMatch(body, /private|hidden|fan.test|controllable/);
});

test("incomplete, inconsistent and malformed attributes cannot prove absence", () => {
    const full = [28, 65528, 65529, 65531, 65532, 65533];
    assert.equal(thermostatFlags(full, false).absentFlags, 16384);
    for (const list of [null, [28], [...full, 28], [...full, -1], [...full, 17], [...full, 18]])
        assert.equal(thermostatFlags(list, false).absentFlags, undefined);
    assert.equal(thermostatFlags(full, true).readFlags, 16386);
    assert.equal(haFlags("fan", { state: "unavailable", attributes: { percentage: 25 } }), 0);
    assert.equal(haFlags("humidifier", { state: "on", attributes: { current_humidity: 0, humidity: 110 } }), 257);
});

test("optional metadata yields to the 96 KiB inventory limit", async () => {
    const devices = Array.from({ length: 200 }, (_, i) => ({
        id: String(i).padStart(32, "0"), name: "a".repeat(94),
        endpoints: [1, 2, 3].map(n => ({ id: String(n).padStart(32, "0"),
            capability: "power", transport: "matter", available: true, readFlags: 1 }))
    }));
    const body = await publish(devices);
    assert.ok(Buffer.byteLength(body) <= 96 * 1024);
    assert.doesNotMatch(body, /readFlags/);
    await assert.rejects(publish([...devices, devices[0]]), RangeError);
});

test("Matter uses a single read and only sends normalized evidence", async () => {
    const { readMatterDirect } = await import("../kuutune_connecter/matter-direct.mjs");
    const devices = [{ id: "1".repeat(32), name: "test", endpoints: [{
        id: "2".repeat(32), entityId: "climate.test", transport: "matter", capability: "climate",
        matterId: "0000000000000001-0000000000000002-MatterNodeDevice-1-MatterThermostat-513-0",
        climateModes: ["off"], available: true
    }] }];
    let reads = 0;
    const socket = new EventTarget();
    const emit = payload => queueMicrotask(() => socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(payload) })));
    socket.close = () => {};
    socket.send = data => {
        reads++;
        const request = JSON.parse(data);
        assert.equal(request.command, "read_attribute");
        assert.ok(request.args.attribute_path.includes("1/513/65531"));
        emit({ message_id: request.message_id, result: {
            "1/513/28": 0, "1/513/65531": [28, 65528, 65529, 65531, 65532, 65533, 44555]
        } });
    };
    emit({ compressed_fabric_id: 1 });
    await readMatterDirect("ws://core-matter-server:5580/ws", devices, () => socket,
        Date.now, new Map(), new Map([["climate.test", true]]));
    assert.equal(reads, 1);
    const body = await publish(devices);
    const direct = JSON.parse(body)[0].endpoints.find(ep => ep.transport === "matter-direct");
    assert.equal(direct.absentFlags, 16384);
    assert.doesNotMatch(body, /65531|44555|climate\.test/);
});

test("humidifier mode is read-only, bounded and requires approved power", async () => {
    const id = "1".repeat(32), entity_id = "humidifier.mock";
    for (const mode of ["normal", "auto", "private", null]) {
        const devices = groupDevices([{ id, name: "mock" }],
            [{ id: "2".repeat(32), device_id: id, entity_id, platform: "switchbot" }],
            [{ entity_id, state: "on", attributes: { mode, humidity: 35 } }],
            [{ power: entity_id, humidifier_output: true }]);
        assert.equal(JSON.parse(await publish(devices))[0].endpoints[0].humidifierMode, undefined);
        let ep;
        await createInventoryPublisher(settings, async (_, request) => {
            ep = JSON.parse(request.body)[0].endpoints[0];
            return { status: 204 };
        }, new Set([entity_id]))(devices);
        assert.equal(ep.humidifierMode, ["normal", "auto"].includes(mode) ? mode : undefined);
        assert.equal(ep.humidifierOutput, mode === "normal" ? true : undefined);
        assert.equal(ep.humidifierPercentage, mode === "normal" ? 35 : undefined);
    }
});

test("mode yields to the inventory limit without changing power permissions", async () => {
    const devices = Array.from({ length: 200 }, (_, i) => ({
        id: String(i).padStart(32, "0"), name: "あ".repeat(60) + "a".repeat(24),
        endpoints: [{ id: String(i + 200).padStart(32, "0"), entityId: "humidifier.mock",
            transport: "bluetooth", homeAssistantIntegration: "switchbot-bluetooth", capability: "power",
            available: true, powerOn: false, humidifierMode: "auto", readFlags: 3 }]
    }));
    let body;
    await createInventoryPublisher(settings, async (_, request) => {
        body = request.body;
        return { status: 204 };
    }, new Set(["humidifier.mock"]))(devices);
    assert.ok(Buffer.byteLength(body) <= 96 * 1024);
    const rows = JSON.parse(body);
    assert.equal(rows.length, 200);
    for (const { endpoints: [ep] } of rows) {
        assert.equal(ep.humidifierMode, undefined);
        assert.equal(ep.powerOn, false);
        assert.equal(ep.controllable, true);
    }
});
