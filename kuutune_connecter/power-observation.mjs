// SPDX-License-Identifier: Apache-2.0
export const systemClock = {
    now: () => performance.now(),
    sleep: ms => new Promise(resolve => setTimeout(resolve, ms)),
    log: event => console.info("HA Matter", new Date().toISOString(), JSON.stringify(event)),
};

// A read that stalls or changes generation cannot establish continuous agreement.
export async function observePower(on, read, clock = systemClock, attributesMatch = () => true) {
    const start = clock.now(), deadline = start + 15000;
    let confirmed, previous, changes;
    try {
        while (clock.now() < deadline) {
            const startedRead = clock.now();
            const sample = await read(deadline - startedRead);
            const now = clock.now();
            if (now >= deadline || now - startedRead > 2000 || (previous != null && now - previous > 2000)) return "Unknown";
            previous = now;
            const { matter, bluetooth } = sample;
            if (![matter, bluetooth].every(x => x === "on" || x === "off")) return "Unknown";
            const times = [sample.matterChanged, sample.bluetoothChanged];
            const expected = on ? "on" : "off";
            const match = matter === expected && bluetooth === expected && attributesMatch(sample);
            if (confirmed != null && (!match || times.some((t, i) => t !== changes[i]))) {
                clock.log({ status: "Mismatch", elapsedMs: now - start, matter, bluetooth, changes: times });
                return "Mismatch";
            }
            if (match && confirmed == null) {
                confirmed = now;
                changes = times;
                clock.log({ status: "Confirmed", elapsedMs: now - start, changes });
            } else if (!match) {
                clock.log({ status: "Waiting", matter, bluetooth, elapsedMs: now - start, changes: times });
            }
            if (confirmed != null && now - confirmed >= (on ? 5000 : 3000)) return "Stable";
            await clock.sleep(Math.max(0, Math.min(1000 - (now - startedRead), deadline - now)));
        }
        return confirmed == null ? "Mismatch" : "Unknown";
    } catch {
        return "Unknown";
    }
}
