'use strict';

const fs = require('node:fs');
const path = require('node:path');

function loadEnv() {
    const env = {};
    for (const line of fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8').split(/\r?\n/)) {
        const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
        if (match && !line.trim().startsWith('#')) env[match[1]] = match[2].replace(/^["']|["']$/g, '');
    }
    return env;
}

function csvRows(text) {
    const rows = [];
    let row = [], value = '', quoted = false;
    text = String(text || '').replace(/^\uFEFF/, '');
    for (let index = 0; index < text.length; index++) {
        const character = text[index];
        if (quoted) {
            if (character === '"') {
                if (text[index + 1] === '"') { value += '"'; index++; } else quoted = false;
            } else value += character;
        } else if (character === '"') quoted = true;
        else if (character === ';') { row.push(value); value = ''; }
        else if (character === '\n') { row.push(value); rows.push(row); row = []; value = ''; }
        else if (character !== '\r') value += character;
    }
    if (value || row.length) { row.push(value); rows.push(row); }
    return rows;
}

async function main() {
    const dateArgument = process.argv.find(argument => argument.startsWith('--date='));
    const date = dateArgument && dateArgument.slice('--date='.length);
    const apply = process.argv.includes('--apply');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) throw new Error('Aufruf: node scripts/correct-survey-nonparticipants.js --date=YYYY-MM-DD [--apply]');

    const env = loadEnv();
    const baseUrl = new URL(env.SUPABASE_URL).origin;
    const key = env.SUPABASE_SERVICE_KEY || env.SUPABASE_SECRET_KEY;
    if (!baseUrl || !key) throw new Error('Supabase-Konfiguration fehlt');
    const headers = { apikey: key, ...(key.startsWith('eyJ') ? { Authorization: `Bearer ${key}` } : {}) };
    const keys = ['umfragen.json', 'zahlungen.json', 'spieler.csv'];
    const query = new URLSearchParams({ select: 'key,value,updated_at', key: `in.(${keys.join(',')})` });
    const response = await fetch(`${baseUrl}/rest/v1/kv?${query}`, { headers });
    if (!response.ok) throw new Error(`Supabase-Lesen fehlgeschlagen (${response.status}): ${await response.text()}`);
    const rows = await response.json();
    const records = Object.fromEntries(rows.map(row => [row.key, row]));
    for (const name of keys) if (!records[name]) throw new Error(`Produktionsdatum fehlt: ${name}`);

    const surveys = JSON.parse(records['umfragen.json'].value);
    const payments = JSON.parse(records['zahlungen.json'].value);
    const targetIds = new Set((payments.spieltage || []).filter(day => day.datum === date).map(day => day.id));
    const targetDays = Object.values(surveys.days || {}).filter(day => targetIds.has(day.id));
    if (targetIds.size !== 1 || targetDays.length !== 1) throw new Error(`Erwartet wurde genau ein Umfragespieltag am ${date}; gefunden: Spieltage=${targetIds.size}, Umfragen=${targetDays.length}`);

    const day = targetDays[0];
    const participants = new Set(day.participants || []);
    const playerRows = csvRows(records['spieler.csv'].value);
    const header = playerRows[0] || [];
    const idIndex = header.indexOf('id'), nameIndex = header.indexOf('name');
    const names = new Map(playerRows.slice(1).map(row => [row[idIndex], row[nameIndex]]));
    const offending = (surveys.ratings?.history || []).filter(change => change.dayId === day.id && !participants.has(change.playerId));
    const groups = new Map();
    for (const change of offending) {
        const groupKey = `${change.playerId}\0${change.attribute}`;
        if (!groups.has(groupKey)) groups.set(groupKey, []);
        groups.get(groupKey).push(change);
    }
    const corrections = [];
    for (const changes of groups.values()) {
        changes.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
        for (let index = 1; index < changes.length; index++) {
            if (changes[index - 1].after !== changes[index].before) throw new Error(`Unterbrochene Änderungskette für ${changes[0].playerId}/${changes[0].attribute}`);
        }
        const first = changes[0], last = changes.at(-1);
        const later = (surveys.ratings.history || []).filter(change => change.playerId === first.playerId && change.attribute === first.attribute && Date.parse(change.at) > Date.parse(last.at));
        if (later.length) throw new Error(`Spätere abhängige Änderungen für ${first.playerId}/${first.attribute}; automatische Korrektur abgebrochen`);
        const current = surveys.ratings?.current?.[first.attribute]?.[first.playerId];
        if (current !== last.after) throw new Error(`Aktueller Wert passt nicht zur letzten Änderung für ${first.playerId}/${first.attribute}: ${current} statt ${last.after}`);
        corrections.push({ playerId: first.playerId, player: names.get(first.playerId) || first.playerId, attribute: first.attribute, before: last.after, after: first.before, entries: changes.length });
    }

    console.log(JSON.stringify({ date, dayId: day.id, participants: [...participants].map(id => names.get(id) || id), corrections }, null, 2));
    if (!apply) return;
    if (!corrections.length) throw new Error('Keine unzulässigen Nichtteilnehmer-Änderungen gefunden');

    const offendingSet = new Set(offending);
    surveys.ratings.history = surveys.ratings.history.filter(change => !offendingSet.has(change));
    for (const correction of corrections) surveys.ratings.current[correction.attribute][correction.playerId] = correction.after;
    for (const submission of Object.values(day.submissions || {})) {
        for (const playerId of Object.keys(submission.eloChanges || {})) if (!participants.has(playerId)) submission.eloChanges[playerId] = 0;
    }
    if (day.eloDeltas) for (const playerId of Object.keys(day.eloDeltas)) if (!participants.has(playerId)) delete day.eloDeltas[playerId];
    if (day.eloHistory) day.eloHistory.changes = (day.eloHistory.changes || []).filter(change => participants.has(change.playerId));

    const backupDirectory = path.join(__dirname, '..', '.data-backups');
    fs.mkdirSync(backupDirectory, { recursive: true });
    const backupPath = path.join(backupDirectory, `umfragen-before-nonparticipant-correction-${date}-${Date.now()}.json`);
    fs.writeFileSync(backupPath, records['umfragen.json'].value, { encoding: 'utf8', flag: 'wx' });

    const originalUpdatedAt = records['umfragen.json'].updated_at;
    const updateQuery = new URLSearchParams({ key: 'eq.umfragen.json', updated_at: `eq.${originalUpdatedAt}` });
    const updateResponse = await fetch(`${baseUrl}/rest/v1/kv?${updateQuery}`, {
        method: 'PATCH',
        headers: { ...headers, 'Content-Type': 'application/json', Prefer: 'return=representation' },
        body: JSON.stringify({ value: JSON.stringify(surveys, null, 2), updated_at: new Date().toISOString() })
    });
    if (!updateResponse.ok) throw new Error(`Supabase-Schreiben fehlgeschlagen (${updateResponse.status}): ${await updateResponse.text()}`);
    const updated = await updateResponse.json();
    if (updated.length !== 1) throw new Error('Produktionsdaten wurden zwischen Audit und Korrektur verändert; nichts geschrieben');
    console.log(JSON.stringify({ applied: true, backupPath, correctedEntries: offending.length, correctedValues: corrections.length }, null, 2));
}

main().catch(error => { console.error(error.message); process.exitCode = 1; });
