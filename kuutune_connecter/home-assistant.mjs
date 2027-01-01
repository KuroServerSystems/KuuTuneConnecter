// SPDX-License-Identifier: Apache-2.0
import { observePower, systemClock } from "./power-observation.mjs";
const SUPERVISOR_API = "http://supervisor/core/api/";
const SENSOR_ID = /^sensor\.[a-z0-9_]+$/;
const SWITCH_ID = /^(switch|fan|humidifier)\.[a-z0-9_]+$/;
const CLIMATE_ID = /^climate\.[a-z0-9_]+$/;
export const CLIMATE_MODES = new Set(["off", "heat", "cool", "auto", "fan_only"]);
const MAX_READING_AGE_MS = 5 * 60_000;

export class HomeAssistantProvider {
    #token;
    #devices = new Map();
    #fetch;
    #now;

    constructor({ token, devices, fetchRequest = fetch, now = Date.now }) {
        if (typeof token !== "string" || !token.trim() || !Array.isArray(devices)) {
            throw new TypeError("A Supervisor token and device configuration are required");
        }
        this.#token = token;
        this.#fetch = fetchRequest;
        this.#now = now;

        const assigned = new Set();
        for (const { id, temperature, humidity, power, climate, climate_fan_fallback, humidifier_output, water_sensor, water_low_state } of devices) {
            if (typeof id !== "string" || !/^[a-z0-9_-]{1,64}$/.test(id) || this.#devices.has(id)) {
                throw new TypeError("Each device requires a unique local identifier");
            }
            if (!temperature && !humidity && !power && !climate) {
                throw new TypeError("Each device requires at least one supported entity");
            }
            declareSensor(temperature, assigned);
            declareSensor(humidity, assigned);
            if (power !== undefined) {
                if (typeof power !== "string" || !SWITCH_ID.test(power) || assigned.has(power)) {
                    throw new TypeError("Each power entity must be supported and assigned only once");
                }
                assigned.add(power);
            }
            if (climate !== undefined && (typeof climate !== "string" || !CLIMATE_ID.test(climate) || assigned.has(climate))) {
                throw new TypeError("Each climate entity must be supported and assigned only once");
            }
            if (climate) assigned.add(climate);
            if (climate_fan_fallback !== undefined && (!climate || climate_fan_fallback !== "off")) {
                throw new TypeError("The off fallback requires an approved climate entity");
            }
            if (humidifier_output === true && !power?.startsWith("humidifier.")) {
                throw new TypeError("Humidifier output requires an approved humidifier entity");
            }
            if (water_sensor !== undefined || water_low_state !== undefined) {
                if (humidifier_output !== true || typeof water_sensor !== "string" ||
                    !/^binary_sensor\.[a-z0-9_]+$/.test(water_sensor) || assigned.has(water_sensor) ||
                    !["on", "off"].includes(water_low_state)) throw new TypeError("Invalid water sensor assignment");
                assigned.add(water_sensor);
            }
            this.#devices.set(id, { temperature, humidity, power, climate, humidifierOutput: humidifier_output === true });
        }
    }

    async read(id) {
        const snapshot = await this.readSnapshot(id);
        return {
            temperatureC: snapshot.temperature?.fresh ? snapshot.temperature.value : null,
            relativeHumidity: snapshot.humidity?.fresh ? snapshot.humidity.value : null,
        };
    }

    async readSnapshot(id) {
        const { temperature, humidity } = this.#device(id);
        const [temperatureState, humidityState] = await Promise.all([
            this.#readSensor(temperature, "temperature"),
            this.#readSensor(humidity, "humidity"),
        ]);
        return { temperature: temperatureState, humidity: humidityState };
    }

    async setPower(id, on) {
        const { power } = this.#device(id);
        if (!power || typeof on !== "boolean") {
            throw new TypeError("An enabled power entity and boolean command are required");
        }
        const domain = power.split(".")[0];
        const service = on ? "turn_on" : "turn_off";
        await this.#request(`services/${domain}/${service}`, { entity_id: power });
    }

    async setFanSpeed(id, percentage, expiresAt) {
        const { power } = this.#device(id);
        if (!power?.startsWith("fan.") || !Number.isInteger(percentage) || percentage < 0 || percentage > 100) {
            throw new TypeError("An enabled fan entity and valid percentage are required");
        }
        const state = await (await this.#request("states/" + power)).json();
        if (state.entity_id !== power || !["on", "off"].includes(state.state) ||
            !Number.isInteger(state.attributes?.supported_features) || !(state.attributes.supported_features & 1) ||
            this.#now() >= expiresAt) throw new RangeError("Fan speed control is unavailable or expired");
        if (percentage === 0) await this.#request("services/fan/turn_off", { entity_id: power });
        else await this.#request("services/fan/set_percentage", { entity_id: power, percentage });
    }

    async setHumidifierOutput(id, percentage, expiresAt) {
        const { power, humidifierOutput } = this.#device(id);
        if (!humidifierOutput || !Number.isInteger(percentage) || percentage < 0 || percentage > 100) {
            throw new TypeError("An enabled humidifier and valid output percentage are required");
        }
        const state = await (await this.#request("states/" + power)).json();
        if (state.entity_id !== power || !["on", "off"].includes(state.state) || this.#now() >= expiresAt ||
            (percentage > 0 && state.attributes?.mode !== "normal")) {
            throw new RangeError("Humidifier output is unavailable or expired");
        }
        const payload = { entity_id: power };
        if (percentage === 0) {
            await this.#request("services/humidifier/turn_off", payload);
            return;
        }
        await this.#request("services/humidifier/set_humidity", { ...payload, humidity: percentage });
        if (state.state === "off") {
            if (this.#now() >= expiresAt) throw new RangeError("Humidifier output command expired before startup");
            await this.#request("services/humidifier/turn_on", payload);
        }
    }

    #device(id) {
        const device = this.#devices.get(id);
        if (!device) throw new RangeError("Unknown local device");
        return device;
    }

    async setClimate(id, mode, temperatureC, expiresAt = Infinity) {
        const { climate } = this.#device(id);
        if (!climate || !CLIMATE_MODES.has(mode)) throw new TypeError("An enabled climate entity and mode are required");
        const state = await (await this.#request("states/" + climate)).json();
        if (state.entity_id !== climate || ["unavailable", "unknown"].includes(state.state) ||
            !state.attributes?.hvac_modes?.includes(mode)) {
            throw new RangeError("Requested HVAC mode is unavailable");
        }
        if (mode === "off" || mode === "fan_only") {
            if (temperatureC != null) throw new RangeError("This HVAC mode has no target temperature");
            if (this.#now() >= expiresAt) throw new RangeError("Climate command expired");
            await this.#request("services/climate/set_hvac_mode", { entity_id: climate, hvac_mode: mode });
            return;
        }
        if (!Number.isFinite(temperatureC) || temperatureC < 10 || temperatureC > 35 ||
            !Number.isInteger(state.attributes.supported_features) || !(state.attributes.supported_features & 1)) {
            throw new RangeError("Target temperature control is unavailable");
        }
        const system = await (await this.#request("config")).json();
        const unit = system.unit_system?.temperature;
        const temperature = unit === "°C" ? temperatureC : unit === "°F" ? temperatureC * 9 / 5 + 32 : NaN;
        const { min_temp, max_temp } = state.attributes;
        if (!Number.isFinite(temperature) || !Number.isFinite(min_temp) || !Number.isFinite(max_temp) ||
            temperature < min_temp || temperature > max_temp) throw new RangeError("Target temperature is outside the device range");
        if (this.#now() >= expiresAt) throw new RangeError("Climate command expired");
        await this.#request("services/climate/set_temperature",
            { entity_id: climate, hvac_mode: mode, temperature: Number(temperature.toFixed(2)) });
    }

    async #readSensor(entityId, deviceClass) {
        if (!entityId) return null;
        const response = await this.#request(`states/${entityId}`);
        const state = await response.json();
        return state.entity_id === entityId ? parseSensorState(state, deviceClass, this.#now()) : null;
    }

    async #request(path, payload) {
        const response = await this.#fetch(new URL(path, SUPERVISOR_API), {
            method: payload === undefined ? "GET" : "POST",
            headers: {
                Authorization: `Bearer ${this.#token}`,
                "Content-Type": "application/json",
            },
            body: payload === undefined ? undefined : JSON.stringify(payload),
            redirect: "error",
            signal: AbortSignal.timeout(8_000),
        });
        if (!response.ok) throw new Error(`Home Assistant returned HTTP ${response.status}`);
        return response;
    }
}

export function parseSensorState(state, deviceClass, now = Date.now()) {
    const attributes = state.attributes;
    if (attributes?.device_class !== deviceClass || typeof state.state !== "string" || !state.state.trim()) return null;
    const timestamp = state.last_reported ?? state.last_updated;
    const age = now - Date.parse(timestamp);
    if (!Number.isFinite(age) || age < -10_000) return null;
    const value = Number(state.state);
    if (!Number.isFinite(value)) return null;
    const unit = attributes.unit_of_measurement;
    const reading = { value, timestamp, fresh: age <= MAX_READING_AGE_MS };
    if (deviceClass === "humidity") return unit === "%" && value >= 0 && value <= 100 ? reading : null;
    if (unit === "°C") return reading;
    if (unit === "°F") return { ...reading, value: (value - 32) * 5 / 9 };
    if (unit === "K") return { ...reading, value: value - 273.15 };
    return null;
}

function declareSensor(entityId, assigned) {
    if (entityId === undefined) return;
    if (typeof entityId !== "string" || !SENSOR_ID.test(entityId) || assigned.has(entityId)) {
        throw new TypeError("Each sensor entity must be valid and assigned only once");
    }
    assigned.add(entityId);
}

// The caller holds the physical device lock until the terminal observation.
const lastPower = new Map();
export async function sendHaMatterPower(binding, command, discover, current, token, fetchRequest = fetch,
    clock = systemClock, history = lastPower) {
    const { powerOn: on, climate, fan, humidifier, expiresAt } = command;
    if (climate != null || fan != null || humidifier != null || typeof on !== "boolean" ||
        !Number.isFinite(expiresAt) || Date.now() >= expiresAt ||
        !/^switch\.[a-z0-9_]+$/.test(binding.entity) || !SWITCH_ID.test(binding.source)) return "Rejected";
    async function valid() {
        const matches = (await discover()).flatMap(d => d.endpoints).filter(e => e.id === binding.endpointId);
        return matches.length === 1 && matches[0].available && current() &&
            JSON.stringify(matches[0].haMatter) === JSON.stringify(binding);
    }
    const read = async (id, remaining) => {
        const response = await fetchRequest(new URL("states/" + id, SUPERVISOR_API), {
            method: "GET", headers: { Authorization: "Bearer " + token }, redirect: "error", cache: "no-store",
            signal: AbortSignal.timeout(Math.max(1, Math.ceil(Math.min(remaining, 1500)))),
        });
        if (!response.ok) throw new Error("Power observation unavailable");
        const state = await response.json();
        if (state.entity_id !== id || !Number.isFinite(Date.parse(state.last_changed)))
            throw new Error("Invalid power observation");
        return state;
    };
    if (!await valid()) return "Rejected";
    const destination = new HomeAssistantProvider({ token, fetchRequest,
        devices: [{ id: binding.owner, power: binding.entity }] });
    const sent = clock.now(), intervalMs = sent - (history.get(binding.cloud) ?? -Infinity);
    if (intervalMs < 5000 || Date.now() >= expiresAt || !current()) return "Rejected";
    history.set(binding.cloud, sent);
    clock.log({ status: "Sending", on, intervalMs: Number.isFinite(intervalMs) ? intervalMs : null });
    try {
        await destination.setPower(binding.owner, on);
        clock.log({ status: "Accepted", elapsedMs: clock.now() - sent });
        const result = await observePower(on, async remaining => {
            if (!current()) throw new Error("Inventory changed");
            const [m, b] = await Promise.all([read(binding.entity, remaining), read(binding.source, remaining)]);
            return { matter: m.state, bluetooth: b.state, matterChanged: Date.parse(m.last_changed), bluetoothChanged: Date.parse(b.last_changed) };
        }, clock);
        if (result === "Stable" && !await valid()) return "Unknown";
        return result;
    } catch {
        return "Unknown";
    }
}
