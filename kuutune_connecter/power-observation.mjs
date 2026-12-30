// SPDX-License-Identifier: Apache-2.0
export const systemClock = {
    now: () => performance.now(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    log: event => console.info("HA Matter", new Date().toISOString(), JSON.stringify(event)),
};

export const observationLimitMs = 30_000;

// A read that stalls or changes generation cannot establish continuous agreement.
export async function observePower(on, read, clock = systemClock, attributesMatch = () => true) {
    const start = clock.now();
    const reflectBy = start + 25_000;
    const deadline = start + observationLimitMs;
    const stableFor = on ? 5000 : 3000;
    const expected = on ? "on" : "off";
    let confirmed, previous, agreedTimes, lastMatter, lastBluetooth;
    let matterReversals = 0, bluetoothReversals = 0;
    try {
        while (clock.now() <= deadline) {
            const startedRead = clock.now();
            if (confirmed == null && startedRead > reflectBy) return "Mismatch";
            const phaseEnd = confirmed == null ? reflectBy : deadline;
            const sample = await read(Math.max(1, phaseEnd - startedRead));
            const now = clock.now();
            if (now > deadline || now - startedRead > 2000 || (previous != null && now - previous > 2000)) return "Unknown";
            previous = now;
            const { matter, bluetooth } = sample;
            if (![matter, bluetooth].every(x => x === "on" || x === "off")) return "Unknown";
            const times = [sample.matterChanged, sample.bluetoothChanged];
            // Only count observed departures from the requested state, never the initial lag.
            if (lastMatter === expected && matter !== expected) matterReversals++;
            if (lastBluetooth === expected && bluetooth !== expected) bluetoothReversals++;
            lastMatter = matter;
            lastBluetooth = bluetooth;
            const trace = {
                elapsedMs: now - start, matter, bluetooth, changes: times,
                matterReversals, bluetoothReversals,
            };
            const both = matter === expected && bluetooth === expected;
            const match = both && attributesMatch(sample);
            // A fan attribute may settle later. Never let that mask a power reversal.
            if ((agreedTimes && (!both || times.some((t, i) => t !== agreedTimes[i]))) ||
                (confirmed != null && !match)) {
                clock.log({ status: "Mismatch", ...trace });
                return "Mismatch";
            }
            if (both) agreedTimes ??= times;
            if (confirmed == null && (now > reflectBy || (!match && now === reflectBy))) {
                clock.log({ status: "Mismatch", ...trace });
                return "Mismatch";
            }
            if (match && confirmed == null) {
                confirmed = now;
                clock.log({ status: "Confirmed", ...trace });
            } else if (!match) {
                clock.log({ status: "Waiting", ...trace });
            }
            if (confirmed != null && now - confirmed >= stableFor) {
                clock.log({ status: "ObservationComplete", ...trace });
                return "Stable";
            }
            if (now >= deadline) return "Unknown";
            await clock.sleep(Math.max(0, Math.min(1000 - (now - startedRead), (confirmed == null ? reflectBy : deadline) - now)));
        }
        return confirmed == null ? "Mismatch" : "Unknown";
    } catch {
        return "Unknown";
    }
}
