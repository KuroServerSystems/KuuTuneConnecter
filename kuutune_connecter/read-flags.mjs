// SPDX-License-Identifier: Apache-2.0
const percent = v => Number.isFinite(v) && v >= 0 && v <= 100;
const mode = v => typeof v === "string" && !!v.trim();

export function haFlags(domain, { state, attributes: a = {} }) {
    if (!a || !["on", "off"].includes(state)) return 0;
    if (domain === "fan") return 1 | (percent(a.percentage) ? 16 : 0) | (mode(a.preset_mode) ? 2 : 0);
    if (domain === "humidifier") return 1 | (mode(a.mode) ? 2 : 0) |
        (percent(a.current_humidity) ? 256 : 0) | (percent(a.humidity) ? 128 : 0);
    return domain === "switch" ? 1 : 0;
}

export function thermostatFlags(list, measuredSetpoint) {
    const valid = Array.isArray(list) && list.length <= 1024 &&
        list.every(id => Number.isInteger(id) && id >= 0 && id <= 0xffffffff) &&
        new Set(list).size === list.length && [28, 65528, 65529, 65531, 65532, 65533].every(id => list.includes(id));
    if (measuredSetpoint || valid && (list.includes(17) || list.includes(18))) return { readFlags: 16386 };
    return valid ? { readFlags: 2, absentFlags: 16384 } : { readFlags: 2 };
}
