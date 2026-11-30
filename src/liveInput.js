export const KEY_SEMITONES = {
    KeyZ: 0, KeyS: 1, KeyX: 2, KeyD: 3, KeyC: 4, KeyV: 5, KeyG: 6, KeyB: 7, KeyH: 8, KeyN: 9, KeyJ: 10, KeyM: 11,
    Comma: 12, KeyL: 13, Period: 14, Semicolon: 15, Slash: 16,
    KeyQ: 12, Digit2: 13, KeyW: 14, Digit3: 15, KeyE: 16, KeyR: 17, Digit5: 18, KeyT: 19, Digit6: 20, KeyY: 21,
    Digit7: 22, KeyU: 23, KeyI: 24, Digit9: 25, KeyO: 26, Digit0: 27, KeyP: 28
};

const MOD_KINDS = { 
    ControlLeft: 'ctrl', ControlRight: 'ctrl',
    ShiftLeft: 'shift', ShiftRight: 'shift'
};

export function velocityToVolume(velocity) {
    return Math.max(1, Math.min(15, Math.floor(velocity / 8)));
}

export function isTypingTarget(el) {
    if (!el) return false;
    if (el.isContentEditable || el.tagName === 'TEXTAREA') return true;
    return el.tagName === 'INPUT'
        && !['checkbox', 'radio', 'button', 'submit', 'range', 'color', 'file'].includes(el.type);
}

export function createLiveInput({
    noteOn = () => {},
    noteOff = () => {},
    onOctaveChange = () => {},
    startOctave = 4,
    minOctave = 2,
    maxOctave = 7,
    tapMaxMs = 350,
    now = () => performance.now()
} = {}) {
    let enabled = false;
    let octave = Math.max(minOctave, Math.min(maxOctave, startOctave));
    const sources = new Map();
    const counts = new Map();
    let tapCandidate = null;
    let tapStart = 0;
    const sustainChannels = new Set();
    const sustained = new Set();

    function press(source, pitch, velocity = null) {
        if (sources.has(source)) release(source, true);
        sources.set(source, pitch);
        const n = counts.get(pitch) ?? 0;
        counts.set(pitch, n + 1);
        if (n === 0) noteOn(pitch, velocity);
    }

    function release(source, force = false) {
        if (!sources.has(source)) return false;
        if (!force && source.startsWith('midi:') && sustainChannels.has(Number(source.split(':')[1]))) {
            sustained.add(source);
            return true;
        }
        sustained.delete(source);
        const pitch = sources.get(source);
        sources.delete(source);
        const n = (counts.get(pitch) ?? 1) - 1;
        if (n <= 0) {
            counts.delete(pitch);
            noteOff(pitch);
        } else {
            counts.set(pitch, n);
        }
        return true;
    }

    function releaseWhere(prefix) {
        for (const source of [...sources.keys()]) {
            if (source.startsWith(prefix)) release(source, true);
        }
    }

    function releaseAll(prefix = '') {
        releaseWhere(prefix);
        if (prefix === '' || prefix === 'midi:') sustainChannels.clear();
    }

    function setOctave(n) {
        const next = Math.max(minOctave, Math.min(maxOctave, n));
        if (next === octave) return false;
        octave = next;
        onOctaveChange(octave);
        return true;
    }

    function keyDown(e) {
        if (!enabled || isTypingTarget(e.target)) return false;

        const kind = MOD_KINDS[e.code];
        if (kind) {
            if (!e.repeat) {
                const others = (e.ctrlKey && kind !== 'ctrl') || (e.shiftKey && kind !== 'shift') || e.altKey || e.metaKey;
                tapCandidate = others ? null : kind;
                tapStart = now();
            }
            return false;
        }

        tapCandidate = null;

        if (e.ctrlKey || e.metaKey || e.altKey) return false;

        const semitone = KEY_SEMITONES[e.code];
        if (semitone === undefined) return false;
        if (e.repeat) return true;

        const pitch = 12 * (octave - 1) + semitone;
        if (pitch <= 127) press('key:' + e.code, pitch, null);
        return true;
    }

    function keyUp(e) {
        const kind = MOD_KINDS[e.code];
        if (kind) {
            const wasTap = enabled && tapCandidate === kind && now() - tapStart <= tapMaxMs;
            tapCandidate = null;
            if (wasTap) setOctave(octave + (kind === 'shift' ? 1 : -1));
            return false;
        }
        return release('key:' + e.code);
    }

    function cancelTap() {
        tapCandidate = null;
    }

    function blur() {
        tapCandidate = null;
        releaseAll('key:');
    }

    function midiMessage(data) {
        const status = data[0] & 0xF0;
        const channel = data[0] & 0x0F;
        const key = data[1];
        const value = data[2];
        const source = `midi:${channel}:${key}`;
        if (status === 0x90 && value > 0) press(source, key - 12, value);
        else if (status === 0x80 || status === 0x90) release(source);
        else if (status === 0xB0 && key === 64) {
            if (value >= 64) {
                sustainChannels.add(channel);
            } else {
                sustainChannels.delete(channel);
                for (const s of [...sustained]) {
                    if (s.startsWith(`midi:${channel}:`))
                        release(s, true);
                }
            }
        }
        else if (status === 0xB0 && (key === 120 || key === 123)) releaseWhere('midi:');
    }

    function setEnabled(on) {
        enabled = !!on;
        if (!enabled) blur();
    }

    return {
        keyDown, keyUp, midiMessage, cancelTap, blur, releaseAll, setEnabled, setOctave,
        get enabled() { return enabled; },
        get octave() { return octave; },
        get heldPitches() { return [...counts.keys()]; }
    };

}

export async function connectMidiInputs(live, { onDevices, onError } = {}) {
    if (typeof navigator === 'undefined' || !navigator.requestMIDIAccess) {
        onError?.('unsupported');
        return null;
    }
    let access;
    try {
        access = await navigator.requestMIDIAccess({ sysex: false });
    } catch (e) {
        onError?.('denied', e);
        return null;
    }

    const bind = () => {
        const names = [];
        for (const input of access.inputs.values()) {
            input.onmidimessage = (e) => live.midiMessage(e.data);
            if (input.state === 'connected') names.push(input.name);
        }
        onDevices?.(names);
    };

    access.onstatechange = (e) => {
        if (e.port.type === 'input' && e.port.state === 'disconnected') live.releaseAll('midi:');
        bind();
    }
    bind();

    return {
        close() {
            for (const input of access.inputs.values()) input.onmidimessage = null;
            access.onstatechange = null;
            live.releaseAll('midi:');
        }
    }
}