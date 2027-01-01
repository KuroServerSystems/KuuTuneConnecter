// SPDX-License-Identifier: Apache-2.0
import { CLIMATE_MODES, parseSensorState } from "./home-assistant.mjs";
import { haFlags } from "./read-flags.mjs";
const REGISTRY_URL = "ws://supervisor/core/websocket";
const QUERIES = ["config/device_registry/list", "config/entity_registry/list", "get_states"];
const PLATFORMS = new Map([["matter", "matter"], ["switchbot", "bluetooth"]]);
const CAPABILITIES = new Map([
    ["switch", "power"], ["fan", "power"], ["humidifier", "power"], ["climate", "climate"],
]);

export async function discoverDevices(token, approvedDevices = [], openSocket = url => new WebSocket(url)) {
    if (typeof token !== "string" || !token) throw new TypeError("A Supervisor token is required");
    const socket = openSocket(REGISTRY_URL);
    try {
        const results = await new Promise((resolve, reject) => {
            const timeout = setTimeout(() => fail(), 8_000);
            const replies = new Map();
            let stage = "challenge";
            const fail = () => {
                clearTimeout(timeout);
                reject(new Error("Home Assistant device discovery failed"));
            };
            socket.addEventListener("error", fail, { once: true });
            socket.addEventListener("close", fail, { once: true });
            socket.addEventListener("message", ({ data }) => {
                try {
                    const message = JSON.parse(data);
                    if (stage === "challenge" && message.type === "auth_required") {
                        stage = "auth";
                        socket.send(JSON.stringify({ type: "auth", access_token: token }));
                    } else if (stage === "auth" && message.type === "auth_ok") {
                        stage = "queries";
                        QUERIES.forEach((type, index) => socket.send(JSON.stringify({ id: index + 1, type })));
                    } else if (stage === "auth" && message.type === "auth_invalid") {
                        fail();
                    } else if (stage === "queries" && message.type === "result" &&
                        Number.isInteger(message.id) && message.id >= 1 && message.id <= QUERIES.length) {
                        if (message.success !== true || !Array.isArray(message.result)) return fail();
                        replies.set(message.id, message.result);
                        if (replies.size === QUERIES.length) {
                            clearTimeout(timeout);
                            resolve(QUERIES.map((_, index) => replies.get(index + 1)));
                        }
                    }
                } catch {
                    fail();
                }
            });
        });
        return groupDevices(...results, approvedDevices);
    } finally {
        socket.close();
    }
}

function waterReading(power, devices, entities, states, now) {
    const links = devices.filter(d => d.power === power.entity_id && d.humidifier_output === true);
    if (links.length !== 1 || !power.device_id ||
        entities.filter(e => e.entity_id === power.entity_id).length !== 1 ||
        states.filter(s => s.entity_id === power.entity_id).length !== 1) return {};
    const { water_sensor: id, water_low_state: low } = links[0];
    if (!/^binary_sensor\.[a-z0-9_]+$/.test(id) || !["on", "off"].includes(low) ||
        devices.filter(d => d.water_sensor === id).length !== 1) return {};
    const sensors = entities.filter(e => e.entity_id === id);
    const rows = states.filter(s => s.entity_id === id);
    if (sensors.length !== 1 || rows.length !== 1 || sensors[0].device_id !== power.device_id ||
        sensors[0].disabled_by || sensors[0].hidden_by || !["on", "off"].includes(rows[0].state)) return {};
    const stamp = rows[0].last_updated;
    if (typeof stamp !== "string" ||
        !/^\d{4}-\d\d-\d\dT([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,6})?(Z|[+-]\d\d:\d\d)$/.test(stamp)) return {};
    const at = Date.parse(stamp);
    if (!Number.isFinite(at) || at > now || now - at >= 180000 ||
        new Date(stamp.slice(0, 10)).toISOString().slice(0, 10) !== stamp.slice(0, 10)) return {};
    return { water: { low: rows[0].state === low, observedAt: new Date(at).toISOString() } };
}

export function groupDevices(devices, entities, states, approvedDevices = [], now = Date.now()) {
    const devicesById = new Map(devices.filter(device => !device.disabled_by).map(device => [device.id, device]));
    const statesByEntity = new Map(states.map(state => [state.entity_id, state]));
    const groups = new Map();
    const identities = new Map();
    const humidifierOutputs = new Set(approvedDevices.filter(device => device.humidifier_output === true).map(device => device.power));
    const climateOffFallback = new Set(approvedDevices.filter(device => device.climate_fan_fallback === "off")
        .map(device => device.climate));

    for (const entity of [...entities].sort((left, right) => String(left.device_id).localeCompare(String(right.device_id)))) {
        if (entity.disabled_by || entity.hidden_by || entity.entity_category) continue;

        const state = statesByEntity.get(entity.entity_id);
        const device = devicesById.get(entity.device_id);
        if (!state || !device || typeof entity.id !== "string") continue;
        const transport = PLATFORMS.get(entity.platform) ??
            (device.connections?.some(([kind]) => kind === "bluetooth") ? "bluetooth" : null);
        if (!transport) continue;

        const domain = entity.entity_id.split(".")[0];
        const deviceClass = state.attributes?.device_class;
        const sensor = domain === "sensor" && ["temperature", "humidity"].includes(deviceClass);
        const capability = sensor ? deviceClass : CAPABILITIES.get(domain);
        if (!capability) continue;
        const climateModes = capability === "climate" && Array.isArray(state.attributes?.hvac_modes)
            ? [...new Set(state.attributes.hvac_modes.filter(mode => CLIMATE_MODES.has(mode)))] : [];

        // A Matter child entry explicitly identifies its physical parent. via_device_id
        // represents a bridge relationship and never establishes physical identity.
        const parent = sensor && transport === "matter" ? devicesById.get(device.parent_device_id) : undefined;
        const physical = parent ?? device;
        const identity = physicalIdentity(physical);
        const key = identity ? identities.get(identity) ?? physical.id : physical.id;
        if (identity) identities.set(identity, key);

        const names = [physical.name_by_user, entity.name, physical.name, entity.original_name,
            state.attributes?.friendly_name, entity.entity_id];
        const nameRank = names.findIndex(name => typeof name === "string" && name.trim());
        let group = groups.get(key);
        if (!group) {
            group = { id: key, name: names[nameRank].trim(), nameRank, endpoints: [] };
            groups.set(key, group);
        } else if (nameRank < group.nameRank) {
            group.name = names[nameRank].trim();
            group.nameRank = nameRank;
        }
        group.endpoints.push({
            id: entity.id,
            entityId: entity.entity_id,
            readFlags: haFlags(domain, state),
            transport,
            ...(entity.platform === "switchbot" ? { homeAssistantIntegration: "switchbot-bluetooth" } : {}),
            ...(transport === "matter" ? { matterId: entity.unique_id } : {}),
            capability,
            available: state.state !== "unavailable" && state.state !== "unknown",
            ...(sensor ? { reading: parseSensorState(state, deviceClass) } : {}),
            ...(capability === "power" && ["on", "off"].includes(state.state) ? { powerOn: state.state === "on" } : {}),
            ...(domain === "humidifier" && entity.platform === "switchbot" && ["on", "off"].includes(state.state)
                ? waterReading(entity, approvedDevices, entities, states, now) : {}),
            ...(domain === "humidifier" && entity.platform === "switchbot" && humidifierOutputs.has(entity.entity_id) &&
                ["on", "off"].includes(state.state) && ["normal", "auto"].includes(state.attributes?.mode)
                ? { humidifierMode: state.attributes.mode } : {}),
            ...(domain === "humidifier" && entity.platform === "switchbot" && humidifierOutputs.has(entity.entity_id) &&
                state.attributes?.mode === "normal" && ["on", "off"].includes(state.state) ? {
                    humidifierOutput: true,
                    ...(Number.isInteger(state.attributes.humidity) && state.attributes.humidity >= 0 && state.attributes.humidity <= 100
                        ? { humidifierPercentage: state.attributes.humidity } : {}),
                } : {}),
            ...(domain === "fan" && Number.isInteger(state.attributes?.supported_features) &&
                (state.attributes.supported_features & 1) ? {
                    fanSpeed: true,
                    ...(Number.isInteger(state.attributes.percentage) && state.attributes.percentage >= 0 &&
                        state.attributes.percentage <= 100 ? { fanPercentage: state.attributes.percentage } : {}),
                } : {}),
            ...(climateModes.length ? { climateModes } : {}),
            ...(climateOffFallback.has(entity.entity_id) && climateModes.includes("off") &&
                !climateModes.includes("fan_only") ? { climateFanFallbackOff: true } : {}),
        });
    }

    groupApprovedSensors(groups, approvedDevices);
    const discoveredSensors = [...groups.values()].flatMap(group => group.endpoints);
    const fallbackTargets = new Map();
    for (const { temperature, humidity, fallback_temperature, fallback_humidity } of approvedDevices) {
        if (!fallback_temperature && !fallback_humidity) continue;
        const primary = temperature || humidity;
        const anchors = entities.filter(entity => entity.entity_id === primary && entity.platform === "matter");
        if (anchors.length !== 1) continue;

        // An unloaded Matter integration disables its registry devices. Use
        // those records only to keep the configured sensor identity.
        const anchorDevice = devices.find(device => device.id === anchors[0].device_id &&
            (!device.disabled_by || device.disabled_by === "config_entry"));
        if (!anchorDevice) continue;
        const physical = anchorDevice.parent_device_id
            ? devices.find(device => device.id === anchorDevice.parent_device_id &&
                (!device.disabled_by || device.disabled_by === "config_entry"))
            : anchorDevice;
        if (!physical) continue;

        const existing = [...groups.values()].find(group => group.endpoints.some(endpoint => endpoint.entityId === primary));
        const identity = physicalIdentity(physical);
        const groupId = existing?.id ?? identities.get(identity) ?? physical.id;
        if (!fallbackTargets.has(groupId)) fallbackTargets.set(groupId, []);
        fallbackTargets.get(groupId).push({ physical, fallback_temperature, fallback_humidity });
    }
    for (const [groupId, links] of fallbackTargets) {
        if (links.length !== 1) continue;
        const [{ physical, fallback_temperature, fallback_humidity }] = links;
        const endpoints = [["temperature", fallback_temperature], ["humidity", fallback_humidity]]
            .flatMap(([capability, entityId]) => {
                if (!entityId) return [];
                const matches = discoveredSensors.filter(endpoint => endpoint.entityId === entityId &&
                    endpoint.capability === capability && endpoint.homeAssistantIntegration === "switchbot-bluetooth");
                return matches.length === 1 ? matches : [];
            });
        if (!endpoints.length) continue;
        if (!groups.has(groupId)) {
            const name = physical.name_by_user || physical.name || groupId;
            groups.set(groupId, { id: groupId, name, nameRank: 2, endpoints: [] });
        }
        const group = groups.get(groupId);
        group.endpoints.push(...endpoints.filter(endpoint => !group.endpoints.some(existing => existing.id === endpoint.id)));
    }
    for (const { power } of approvedDevices) {
        const source = entities.find(entity => entity.entity_id === power && entity.platform === "switchbot");
        const vendorDevice = source && devicesById.get(source.device_id);
        if (!vendorDevice || vendorDevice.parent_device_id) continue;
        const vendor = [...groups.values()].find(group => group.endpoints.some(endpoint => endpoint.entityId === power &&
            endpoint.capability === "power" && endpoint.homeAssistantIntegration === "switchbot-bluetooth"));
        if (!vendor) continue;

        const address = uniqueHardwareAddress(vendorDevice);
        const manufacturer = vendorDevice.manufacturer?.trim().toLowerCase();
        if (!address || !manufacturer) continue;
        if ([...devicesById.values()].filter(device => device.manufacturer?.trim().toLowerCase() === manufacturer &&
            uniqueHardwareAddress(device) === address).length !== 1) continue;
        const matchingDevices = [...devicesById.values()].filter(device => !device.parent_device_id &&
            device.manufacturer?.trim().toLowerCase() === manufacturer && compactHardwareAddress(device.serial_number) === address);
        if (matchingDevices.length !== 1) continue;
        const candidates = entities.filter(entity => entity.device_id === matchingDevices[0].id && entity.platform === "matter" &&
            entity.entity_id.startsWith("switch.") && !entity.disabled_by && !entity.hidden_by && !entity.entity_category);
        if (candidates.length !== 1) continue;
        const matterEntityId = candidates[0].entity_id;
        const matter = [...groups.values()].find(group => group.endpoints.some(endpoint =>
            endpoint.entityId === matterEntityId && endpoint.transport === "matter" && endpoint.capability === "power"));
        if (!matter) continue;
        const endpoint = matter.endpoints.find(entry => entry.entityId === matterEntityId);
        endpoint.matterPowerAuthorizedBy = power;
        endpoint.matterPowerSourceId = vendor.endpoints.find(entry => entry.entityId === power).id;
        if (matter !== vendor) {
            vendor.endpoints.push(endpoint);
            matter.endpoints = matter.endpoints.filter(entry => entry !== endpoint);
            if (!matter.endpoints.length) groups.delete(matter.id);
        }
    }

    const controlAliases = new Map();
    for (const { temperature, humidity, power, climate, cloud_id, control_cloud_id } of approvedDevices) {
        const knownCloudId = typeof cloud_id === "string" && /^[0-9a-f]{12}$/i.test(cloud_id) ? cloud_id.toUpperCase() : null;
        if (knownCloudId && (temperature || humidity)) {
            const sensor = [...groups.values()].find(group => group.endpoints.some(endpoint =>
                endpoint.entityId === (temperature || humidity)));
            if (sensor) sensor.cloudId = knownCloudId;
        }
        const controlId = control_cloud_id ?? knownCloudId;
        if (typeof controlId === "string" && /^[a-z0-9_-]{1,40}$/i.test(controlId) && (power || climate)) {
            const output = [...groups.values()].find(group => group.endpoints.some(endpoint =>
                endpoint.entityId === (power || climate)));
            if (output) {
                if (!controlAliases.has(output)) controlAliases.set(output, new Map());
                controlAliases.get(output).set(controlId.toUpperCase(), controlId);
            }
        }
    }
    for (const [output, aliases] of controlAliases) {
        if (aliases.size === 1) output.controlCloudId = aliases.values().next().value;
    }
    // Never infer HA switch permission merely from the direct Matter association.
    const optedIn = approvedDevices.some(d => d.ha_matter_power);
    for (const device of optedIn ? groups.values() : []) {
        const cloud = device.controlCloudId?.toLowerCase();
        if (!cloud || compactHardwareAddress(cloud) !== cloud ||
            [...groups.values()].filter(d => d.controlCloudId?.toLowerCase() === cloud).length !== 1) continue;
        const matches = [];
        for (const endpoint of device.endpoints) {
            if (!endpoint.matterPowerSourceId || !endpoint.available || typeof endpoint.powerOn !== "boolean" ||
                !/^switch\.[a-z0-9_]+$/.test(endpoint.entityId)) continue;
            const source = endpoint.matterPowerAuthorizedBy;
            const owners = approvedDevices.filter(d => d.power === source || d.ha_matter_power === endpoint.entityId);
            if (owners.length !== 1 || owners[0].power !== source || owners[0].ha_matter_power !== endpoint.entityId ||
                owners[0].control_cloud_id?.toLowerCase() !== cloud || approvedDevices.some(d => d.power === endpoint.entityId)) continue;
            const unique = (id, name) => entities.filter(e => e.id === id || e.entity_id === name);
            const vendor = unique(endpoint.matterPowerSourceId, source);
            const target = unique(endpoint.id, endpoint.entityId);
            if (vendor.length !== 1 || target.length !== 1 || vendor[0].disabled_by || vendor[0].hidden_by ||
                uniqueHardwareAddress(devicesById.get(vendor[0].device_id)) !== cloud ||
                compactHardwareAddress(devicesById.get(target[0].device_id)?.serial_number) !== cloud) continue;
            const authorizedSources = entities.filter(e => e.device_id === vendor[0].device_id &&
                e.platform === "switchbot" && approvedDevices.some(item => item.power === e.entity_id));
            if (authorizedSources.length !== 1 || devices.filter(d => d.id === vendor[0].device_id).length !== 1 ||
                devices.filter(d => d.id === target[0].device_id).length !== 1) continue;
            matches.push({ endpoint, binding: { source, cloud, owner: owners[0].id, entity: endpoint.entityId,
                sourceId: vendor[0].id, endpointId: endpoint.id, vendor: vendor[0].device_id, target: target[0].device_id } });
        }
        if (matches.length === 1)
            Object.defineProperty(matches[0].endpoint, "haMatter", { value: matches[0].binding });
    }
    return [...groups.values()].sort((left, right) => left.name.localeCompare(right.name))
        .map(({ nameRank, ...group }) => group);
}

function groupApprovedSensors(groups, approvedDevices) {
    for (const { temperature, humidity } of approvedDevices) {
        if (!temperature || !humidity) continue;
        const temperatureGroup = [...groups.values()].find(group =>
            group.endpoints.some(endpoint => endpoint.entityId === temperature && endpoint.capability === "temperature"));
        const humidityGroup = [...groups.values()].find(group =>
            group.endpoints.some(endpoint => endpoint.entityId === humidity && endpoint.capability === "humidity"));
        if (!temperatureGroup || !humidityGroup || temperatureGroup === humidityGroup) continue;
        // Only move the approved endpoint. Other endpoints on either HA
        // device have not been identified as part of the same measurement.
        const endpoint = humidityGroup.endpoints.find(candidate => candidate.entityId === humidity);
        temperatureGroup.endpoints.push(endpoint);
        if (humidityGroup.nameRank < temperatureGroup.nameRank) {
            temperatureGroup.name = humidityGroup.name;
            temperatureGroup.nameRank = humidityGroup.nameRank;
        }
        humidityGroup.endpoints = humidityGroup.endpoints.filter(candidate => candidate !== endpoint);
        if (humidityGroup.endpoints.length === 0) groups.delete(humidityGroup.id);
    }
}

function compactHardwareAddress(value) {
    if (typeof value !== "string" || !/^(?:[0-9a-f]{12}|(?:[0-9a-f]{2}:){5}[0-9a-f]{2})$/i.test(value)) return null;
    const normalized = value.replaceAll(":", "").toLowerCase();
    return normalized === "000000000000" || normalized === "ffffffffffff" ? null : normalized;
}

function uniqueHardwareAddress(device) {
    const addresses = new Set((device.connections ?? []).filter(([kind]) => kind === "mac" || kind === "bluetooth")
        .map(([, value]) => compactHardwareAddress(value)).filter(Boolean));
    return addresses.size === 1 ? addresses.values().next().value : null;
}

function physicalIdentity(device) {
    if (device.parent_device_id) return null;
    const connections = (device.connections ?? [])
        .filter(([kind, address]) => ["mac", "bluetooth"].includes(kind) &&
            /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(address))
        .map(([kind, address]) => [kind, address.toLowerCase()])
        .filter(([, address]) => !["00:00:00:00:00:00", "ff:ff:ff:ff:ff:ff"].includes(address))
        .map(([kind, address]) => `${kind}:${address}`);
    const unique = [...new Set(connections)];
    return unique.length === 1 ? unique[0] : null;
}
