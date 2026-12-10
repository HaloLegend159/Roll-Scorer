// Builds the site's data files from the Destiny 2 manifest and the DIM community wish list.
// Output:
//   data/index.json      list of weapons for search
//   data/w/<id>.json     perk columns + recommended rolls for one weapon
//   data/meta.json       when the data was built and from which manifest version
import { writeFile, mkdir, rm, readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const API_KEY = process.env.BUNGIE_API_KEY || '';
const WISHLIST_URL = process.env.WISHLIST_URL ||
  'https://raw.githubusercontent.com/48klocs/dim-wish-list-sources/master/voltron.txt';
const OUT = path.resolve(process.env.OUT_DIR || 'data');
const BUNGIE = 'https://www.bungie.net';

const WEAPON_PERKS_CATEGORY = 4241085061; // "Weapon Perks" socket category
const INTRINSIC_CATEGORY = 3956125808;    // holds the weapon's frame (e.g. "Support Frame")
const MIN_ESTIMATE_ROLLS = 10;            // fewest borrowed rolls needed for an estimate
const MAX_ROLLS_PER_SOURCE = 200;         // so one popular gun can't drown out the rest
const ITEM_TYPE_WEAPON = 3;
const DUMMY_CATEGORY = 3109687656;
const MAX_ROLLS_PER_MODE = 3000;          // keeps per-weapon files small
const SKIP_PLUG_CATEGORY = /tracker|shader|masterwork|memento|crafting|v400\.empty/i;

async function getJson(url, headers = {}) {
  const res = await fetch(url, { headers });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText} while fetching ${url}`);
  return res.json();
}

async function loadManifest() {
  // For local testing: point LOCAL_MANIFEST_DIR at a folder with items.json and plugsets.json
  if (process.env.LOCAL_MANIFEST_DIR) {
    const dir = process.env.LOCAL_MANIFEST_DIR;
    return {
      version: 'local',
      items: JSON.parse(await readFile(path.join(dir, 'items.json'), 'utf8')),
      plugSets: JSON.parse(await readFile(path.join(dir, 'plugsets.json'), 'utf8')),
      vendors: JSON.parse(await readFile(path.join(dir, 'vendors.json'), 'utf8').catch(() => '{}')),
      statDefs: JSON.parse(await readFile(path.join(dir, 'stats.json'), 'utf8').catch(() => '{}')),
      statGroups: JSON.parse(await readFile(path.join(dir, 'statgroups.json'), 'utf8').catch(() => '{}')),
      collectibles: JSON.parse(await readFile(path.join(dir, 'collectibles.json'), 'utf8').catch(() => '{}')),
      activities: JSON.parse(await readFile(path.join(dir, 'activities.json'), 'utf8').catch(() => '{}')),
      itemSets: JSON.parse(await readFile(path.join(dir, 'itemsets.json'), 'utf8').catch(() => '{}')),
      sandboxPerks: JSON.parse(await readFile(path.join(dir, 'sandboxperks.json'), 'utf8').catch(() => '{}')),
    };
  }
  const headers = API_KEY ? { 'X-API-Key': API_KEY } : {};
  const manifest = await getJson(`${BUNGIE}/Platform/Destiny2/Manifest/`, headers);
  if (manifest.ErrorCode !== 1) {
    throw new Error(`Bungie API error: ${manifest.Message}. Is the BUNGIE_API_KEY secret set?`);
  }
  const paths = manifest.Response.jsonWorldComponentContentPaths.en;
  console.log('Downloading manifest', manifest.Response.version);
  const [items, plugSets, vendors, statDefs, statGroups, collectibles, activities, itemSets, sandboxPerks] = await Promise.all([
    getJson(BUNGIE + paths.DestinyInventoryItemDefinition),
    getJson(BUNGIE + paths.DestinyPlugSetDefinition),
    getJson(BUNGIE + paths.DestinyVendorDefinition).catch(() => ({})),
    getJson(BUNGIE + paths.DestinyStatDefinition).catch(() => ({})),
    getJson(BUNGIE + paths.DestinyStatGroupDefinition).catch(() => ({})),
    getJson(BUNGIE + paths.DestinyCollectibleDefinition).catch(() => ({})),
    getJson(BUNGIE + paths.DestinyActivityDefinition).catch(() => ({})),
    (paths.DestinyEquipableItemSetDefinition ? getJson(BUNGIE + paths.DestinyEquipableItemSetDefinition) : Promise.resolve({})).catch(() => ({})),
    getJson(BUNGIE + paths.DestinySandboxPerkDefinition).catch(() => ({})),
  ]);
  return { version: manifest.Response.version, items, plugSets, vendors, statDefs, statGroups, collectibles, activities, itemSets, sandboxPerks };
}

// ---------- Wish list ----------

function classifyMode(notes) {
  const tagIdx = notes.indexOf('|tags:');
  const text = (tagIdx >= 0 ? notes.slice(tagIdx + 6) : notes).toLowerCase();
  const pvp = /\bpvp\b|crucible|trials/.test(text);
  const pve = /\bpve\b/.test(text);
  if (pvp && !pve) return 'pvp';
  if (pve && !pvp) return 'pve';
  return 'both';
}

// Strip the tag list and tidy whitespace; returns '' when there's nothing useful
function cleanNote(notes) {
  const tagIdx = notes.indexOf('|tags:');
  const text = (tagIdx >= 0 ? notes.slice(0, tagIdx) : notes).replace(/\s+/g, ' ').trim();
  return text.length >= 8 ? text : '';
}

export function parseWishlist(text) {
  const entries = [];
  let blockNotes = '';
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) { blockNotes = ''; continue; }
    if (line.startsWith('//notes:')) { blockNotes = line.slice(8); continue; }
    if (!line.startsWith('dimwishlist:')) continue;

    const noteIdx = line.indexOf('#notes:');
    const body = line.slice(12, noteIdx >= 0 ? noteIdx : undefined);
    const notes = noteIdx >= 0 ? line.slice(noteIdx + 7) : blockNotes;
    const params = new URLSearchParams(body);
    const item = Number(params.get('item'));
    if (!item || item < 0) continue; // negative = trash list or "any item" wildcard
    const perks = (params.get('perks') || '').split(',').map(Number).filter(Boolean);
    if (!perks.length) continue;
    entries.push({ item, perks, mode: classifyMode(notes), note: cleanNote(notes) });
  }
  return entries;
}

// ---------- Weapons ----------

// Every weapon perk hash we see -> its name, so the inventory page can read rolled perks
const perkNames = {};

function perkColumns(item, items, plugSets) {
  const cat = item.sockets?.socketCategories?.find(c => c.socketCategoryHash === WEAPON_PERKS_CATEGORY);
  if (!cat) return null;
  const columns = [];
  let hasRandomRolls = false;

  for (const idx of cat.socketIndexes) {
    const entry = item.sockets.socketEntries[idx];
    if (!entry) continue;
    if (entry.randomizedPlugSetHash) hasRandomRolls = true;

    let hashes = [];
    const setHash = entry.randomizedPlugSetHash || entry.reusablePlugSetHash;
    if (setHash && plugSets[setHash]) {
      const all = plugSets[setHash].reusablePlugItems;
      for (const p of all) {
        const n = items[p.plugItemHash]?.displayProperties?.name;
        if (n) perkNames[p.plugItemHash] = n;
      }
      hashes = all.filter(p => p.currentlyCanRoll !== false).map(p => p.plugItemHash);
    } else if (entry.reusablePlugItems?.length) {
      hashes = entry.reusablePlugItems.map(p => p.plugItemHash);
    } else if (entry.singleInitialItemHash) {
      hashes = [entry.singleInitialItemHash];
    }

    const byName = new Map();
    for (const h of hashes) {
      const plug = items[h];
      if (plug?.displayProperties?.name) perkNames[h] = plug.displayProperties.name;
      const name = plug?.displayProperties?.name;
      if (!name || /^empty\b/i.test(name)) continue;
      if (SKIP_PLUG_CATEGORY.test(plug.plug?.plugCategoryIdentifier || '')) continue;
      const type = plug.itemTypeDisplayName || '';
      const enhanced = /enhanced/i.test(type);
      const existing = byName.get(name);
      // Enhanced and base perks share a name; keep the base version for display
      if (existing && !(existing.enhanced && !enhanced)) continue;
      byName.set(name, {
        name,
        icon: plug.displayProperties.icon || '',
        inv: plugStats(plug),
        desc: plug.displayProperties.description || '',
        type: type.replace(/^enhanced\s+/i, ''),
        enhanced,
      });
    }
    if (!byName.size) continue;
    const perks = [...byName.values()];
    columns.push({ label: perks[0].type || 'Perk', perks, socket: idx });
  }
  return hasRandomRolls ? columns : null;
}

// Stat changes a perk (or frame) applies. Skips bonuses that only apply in some situations.
function plugStats(plug) {
  const out = {};
  for (const s of plug?.investmentStats || []) {
    if (s.isConditionallyActive || !s.value) continue;
    out[s.statTypeHash] = (out[s.statTypeHash] || 0) + s.value;
  }
  return out;
}

// A weapon's base stats and how raw stat points turn into the numbers shown in-game.
// The game stores "investment" points and runs them through a per-weapon-type curve.
function weaponStats(item, items, statDefs, statGroups) {
  const group = statGroups?.[item.stats?.statGroupHash];
  if (!group?.scaledStats?.length) return null;
  const base = {};
  for (const s of item.investmentStats || []) {
    if (s.isConditionallyActive) continue;
    base[s.statTypeHash] = (base[s.statTypeHash] || 0) + s.value;
  }
  // The frame (intrinsic perk) can carry stats too
  const cat = item.sockets?.socketCategories?.find(c => c.socketCategoryHash === INTRINSIC_CATEGORY);
  const frame = items[item.sockets?.socketEntries?.[cat?.socketIndexes?.[0]]?.singleInitialItemHash];
  for (const [h, v] of Object.entries(plugStats(frame))) base[h] = (base[h] || 0) + v;

  const list = group.scaledStats
    .filter(s => base[s.statHash] !== undefined && statDefs?.[s.statHash]?.displayProperties?.name)
    .map(s => ({
      h: s.statHash,
      name: statDefs[s.statHash].displayProperties.name,
      max: s.maximumValue,
      num: !!s.displayAsNumeric,
      interp: (s.displayInterpolation || []).map(p => [p.value, p.weight]),
    }));
  if (!list.length) return null;
  return { list, base: Object.fromEntries(list.map(s => [s.h, base[s.h]])) };
}

function frameName(item, items) {
  const cat = item.sockets?.socketCategories?.find(c => c.socketCategoryHash === INTRINSIC_CATEGORY);
  const entry = cat && item.sockets.socketEntries[cat.socketIndexes[0]];
  return items[entry?.singleInitialItemHash]?.displayProperties?.name || '';
}

function columnWeight(label) {
  if (/origin/i.test(label)) return 0.5;
  if (/trait/i.test(label)) return 3;
  return 1;
}

function mergeColumns(base, extra) {
  if (extra.length > base.length) [base, extra] = [extra, base];
  base.forEach((col, i) => {
    const other = extra[i];
    if (!other || other.label !== col.label) return;
    const names = new Set(col.perks.map(p => p.name));
    for (const p of other.perks) if (!names.has(p.name)) col.perks.push(p);
  });
  return base;
}

function slug(s) {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'weapon';
}

// ---------- Main ----------

// ---------- Armor ----------

// Helmet, arms, chest, legs, class item
const ARMOR_BUCKETS = [3448274439, 3551918588, 14239492, 20886954, 1585787867];
// The six armor stats, in the order the game lists them (Bungie kept the old stat IDs when it renamed them)
const ARMOR_STATS = [2996146975, 392767087, 1943323491, 1735777505, 144602215, 4244567218];
const ARCHETYPE_NAMES = /^(brawler|bulwark|grenadier|gunner|paragon|specialist)$/i;

function buildArmor({ items, statDefs, itemSets, sandboxPerks }) {
  const stats = ARMOR_STATS.map(h => ({ h, n: statDefs?.[h]?.displayProperties?.name || String(h) }));
  const out = { stats, items: {}, sets: {}, arch: {} };
  const usedSets = new Set();
  for (const [hash, it] of Object.entries(items)) {
    // Archetype plugs (Grenadier, Bulwark and so on) that sit in a socket on Armor 3.0 pieces
    const pc = it?.plug?.plugCategoryIdentifier || '';
    const name = it?.displayProperties?.name || '';
    if (it?.plug && (/archetype/i.test(pc) || (ARCHETYPE_NAMES.test(name) && /armor|archetype/i.test(pc + ' ' + (it.itemTypeDisplayName || ''))))) {
      out.arch[hash] = name;
      continue;
    }
    if (it?.itemType !== 2 || it.redacted || !name) continue;
    const slot = ARMOR_BUCKETS.indexOf(it.inventory?.bucketTypeHash);
    if (slot < 0) continue;
    const set = it.equippingBlock?.equipableItemSetHash || 0;
    if (set) usedSets.add(set);
    // name, class (0 Titan, 1 Hunter, 2 Warlock, 3 any), slot, set, icon, exotic
    out.items[hash] = [name, it.classType ?? 3, slot, set, it.displayProperties.icon || '', it.inventory?.tierType === 6 ? 1 : 0];
  }
  for (const s of usedSets) {
    const d = itemSets?.[s];
    if (!d) continue;
    out.sets[s] = {
      n: d.displayProperties?.name || 'Unnamed set',
      perks: (d.setPerks || []).map(p => {
        const sp = sandboxPerks?.[p.sandboxPerkHash]?.displayProperties || {};
        return [p.requiredSetCount, sp.name || '', sp.description || ''];
      }),
    };
  }
  console.log(`Armor: ${Object.keys(out.items).length} pieces, ${Object.keys(out.sets).length} sets, ${Object.keys(out.arch).length} archetype plugs`);
  return out;
}

async function main() {
  const [{ version, items, plugSets, vendors, statDefs, statGroups, collectibles, activities, itemSets, sandboxPerks }, wishText] = await Promise.all([
    loadManifest(),
    process.env.LOCAL_WISHLIST
      ? readFile(process.env.LOCAL_WISHLIST, 'utf8')
      : fetch(WISHLIST_URL).then(r => { if (!r.ok) throw new Error(`Wish list ${r.status}`); return r.text(); }),
  ]);

  // Damage type, slot and ammo, the way the game's vault filters them
  const ELEMENTS = { 1: 'Kinetic', 2: 'Arc', 3: 'Solar', 4: 'Void', 6: 'Stasis', 7: 'Strand' };
  const SLOTS = { 1498876634: 'Kinetic', 2465295065: 'Energy', 953998645: 'Power' };
  const AMMO = { 1: 'Primary', 2: 'Special', 3: 'Heavy' };

  // Group every random-roll weapon by name (reissues share a name)
  const groups = new Map();
  const hashToGroup = new Map();
  for (const [hash, item] of Object.entries(items)) {
    if (item.itemType !== ITEM_TYPE_WEAPON || item.redacted) continue;
    if (item.itemCategoryHashes?.includes(DUMMY_CATEGORY)) continue;
    const name = item.displayProperties?.name;
    if (!name) continue;
    const cols = perkColumns(item, items, plugSets);
    if (!cols?.length) continue;

    let g = groups.get(name);
    if (!g) {
      g = {
        name,
        hashes: [],
        type: item.itemTypeDisplayName || '',
        tier: item.inventory?.tierTypeName || '',
        icon: item.displayProperties.icon || '',
        screenshot: item.screenshot || '',
        frame: frameName(item, items),
        element: ELEMENTS[item.defaultDamageType] || '',
        slot: SLOTS[item.inventory?.bucketTypeHash] || '',
        ammo: AMMO[item.equippingBlock?.ammoType] || '',
        stats: weaponStats(item, items, statDefs, statGroups),
        columns: cols,
        sockets: {},
        craftable: false,
        sources: new Set(),
        vendors: new Set(),
        activities: new Set(),
      };
      groups.set(name, g);
    } else {
      g.columns = mergeColumns(g.columns, cols);
    }
    g.hashes.push(Number(hash));
    g.sockets[hash] = cols.map(c => c.socket); // which socket holds each perk column
    if (item.inventory?.recipeItemHash) g.craftable = true; // has a crafting pattern
    // Where it drops: the "Source" line from the gun's Collections entry
    const src = (collectibles || {})[item.collectibleHash]?.sourceString?.replace(/^source:\s*/i, '').trim();
    if (src) g.sources.add(src);
    hashToGroup.set(Number(hash), g);
  }
  console.log(`Found ${groups.size} random-roll weapons`);

  // Activities whose reward preview in the game lists the gun (Bungie keeps these current as loot pools change)
  let rewardLinks = 0;
  for (const a of Object.values(activities || {})) {
    const aname = a?.displayProperties?.name?.trim();
    if (!aname || a.redacted) continue;
    for (const r of a.rewards || []) {
      for (const ri of r.rewardItems || []) {
        const g = hashToGroup.get(ri.itemHash);
        if (g && !g.activities.has(aname)) { g.activities.add(aname); rewardLinks++; }
      }
    }
  }
  console.log(`Activity reward previews: ${rewardLinks} weapon links`);

  // Vendors that sell or reward each gun. Xûr is left out: his list is every gun he might ever stock.
  for (const v of Object.values(vendors || {})) {
    const vname = v?.displayProperties?.name;
    if (!vname || /^x[uû]r\b|strange gear/i.test(vname)) continue;
    for (const e of v.itemList || []) {
      const g = hashToGroup.get(e.itemHash);
      if (g) g.vendors.add(vname);
    }
  }

  // Flatten perk indices so rolls can reference them compactly
  for (const g of groups.values()) {
    g.nameToIdx = new Map();
    g.idxToName = [];
    let i = 0;
    g.columns.forEach(col => {
      col.weight = columnWeight(col.label);
      for (const p of col.perks) { g.nameToIdx.set(p.name, i++); g.idxToName.push(p.name); }
    });
    // Perks in trait columns; a recommended roll with no trait perk says little about the gun
    g.traitIdx = new Set();
    let j = 0;
    g.columns.forEach(col => col.perks.forEach(() => { if (col.weight >= 3) g.traitIdx.add(j); j++; }));
    g.rolls = { all: new Map(), pve: new Map(), pvp: new Map() };
    g.notes = [];           // unique curator notes for this weapon
    g.noteIdx = new Map();  // note text -> index
  }

  const wish = parseWishlist(wishText);
  console.log(`Parsed ${wish.length} wish list rolls`);
  let matched = 0;
  for (const { item, perks, mode, note } of wish) {
    const g = hashToGroup.get(item);
    if (!g) continue;
    const idx = [...new Set(perks
      .map(h => g.nameToIdx.get(items[h]?.displayProperties?.name))
      .filter(v => v !== undefined))].sort((a, b) => a - b);
    if (!idx.length) continue;
    if (g.traitIdx.size && !idx.some(i => g.traitIdx.has(i))) continue;
    const key = idx.join(',');
    let ni = -1;
    if (note) {
      if (!g.noteIdx.has(note)) { g.noteIdx.set(note, g.notes.length); g.notes.push(note); }
      ni = g.noteIdx.get(note);
    }
    const targets = mode === 'both' ? ['all', 'pve', 'pvp'] : ['all', mode];
    for (const t of targets) {
      const r = g.rolls[t].get(key) || { w: 0, notes: new Set() };
      r.w++;
      if (ni >= 0 && r.notes.size < 3) r.notes.add(ni);
      g.rolls[t].set(key, r);
    }
    matched++;
  }
  console.log(`Matched ${matched} rolls to weapons`);

  // Weapons nobody has posted rolls for: borrow rolls from similar weapons.
  // First try the same type and frame (e.g. Support Frame Auto Rifles), then just the same type.
  const pools = new Map();
  for (const g of groups.values()) {
    if (!g.rolls.all.size) continue;
    for (const key of [`${g.type}|${g.frame}`, `${g.type}|*`]) {
      if (!pools.has(key)) pools.set(key, []);
      pools.get(key).push(g);
    }
  }
  let estimated = 0;
  for (const g of groups.values()) {
    if (g.rolls.all.size) continue;
    const tries = [[`${g.type}|${g.frame}`, g.frame ? `${g.frame} ${g.type}s` : `${g.type}s`], [`${g.type}|*`, `${g.type}s`]];
    for (const [key, label] of tries) {
      const sources = pools.get(key) || [];
      if (!sources.length) continue;
      const est = { all: new Map(), pve: new Map(), pvp: new Map() };
      let used = 0;
      for (const src of sources) {
        for (const m of Object.keys(est)) {
          const top = [...src.rolls[m].entries()].sort((a, b) => b[1].w - a[1].w).slice(0, MAX_ROLLS_PER_SOURCE);
          for (const [k, r] of top) {
            const idx = [...new Set(k.split(',')
              .map(x => g.nameToIdx.get(src.idxToName[Number(x)]))
              .filter(v => v !== undefined))].sort((a, b) => a - b);
            if (!idx.length) continue;
            if (g.traitIdx.size && !idx.some(x => g.traitIdx.has(x))) continue;
            const key2 = idx.join(',');
            const cur = est[m].get(key2) || { w: 0, notes: new Set() };
            cur.w += r.w;
            est[m].set(key2, cur);
            if (m === 'all') used += r.w;
          }
        }
      }
      if (used >= MIN_ESTIMATE_ROLLS) {
        g.rolls = est;
        g.estimated = { basis: label, weapons: sources.length, rolls: used };
        estimated++;
        break;
      }
    }
  }
  console.log(`Estimated rolls for ${estimated} weapons with no wish list data`);

  // Safety check: never replace good data with a broken build (Bungie outage, bad wish list...)
  const prev = await readFile(path.join(OUT, 'meta.json'), 'utf8').then(JSON.parse).catch(() => null);
  const problems = [];
  if (groups.size < 200) problems.push(`only ${groups.size} weapons found`);
  if (prev?.weapons && groups.size < prev.weapons * 0.9) problems.push(`weapons dropped from ${prev.weapons} to ${groups.size}`);
  if (prev?.wishlistRolls && matched < prev.wishlistRolls * 0.8) problems.push(`wish list rolls dropped from ${prev.wishlistRolls} to ${matched}`);
  if (problems.length && !process.env.FORCE_PUBLISH_OK) {
    throw new Error(`Safety check failed, keeping the old data: ${problems.join('; ')}. ` +
      'If this is expected (e.g. Bungie removed weapons), run the workflow by hand with "force" ticked.');
  }

  // Real-world usage sampled from recent matches (scripts/collect-usage.mjs), if any
  const usage = await readFile(path.join(OUT, 'usage', 'usage.json'), 'utf8').then(JSON.parse).catch(() => null);
  let usageLoadouts = 0;
  // Adept / Timelost / Harrowed copies roll the same perks as the base gun, so pool their usage
  const family = id => id.replace(/-(adept|timelost|harrowed)(-x)*$/, '');
  const usageByFamily = {};
  for (const [wid, modes] of Object.entries(usage?.weapons || {})) {
    const f = (usageByFamily[family(wid)] ||= {});
    for (const [m, c] of Object.entries(modes)) {
      const t = (f[m] ||= { n: 0, perks: {} });
      t.n += c.n;
      for (const [k, v] of Object.entries(c.perks)) t.perks[k] = (t.perks[k] || 0) + v;
    }
  }

  // Day-by-day usage history (written by collect-usage.mjs), pooled like usage above
  const hist = await readFile(path.join(OUT, 'usage', 'history.json'), 'utf8').then(JSON.parse).catch(() => null);
  const histByFamily = {};
  for (const [wid, arr] of Object.entries(hist?.w || {})) {
    const f = (histByFamily[family(wid)] ||= new Array(hist.days.length).fill(0));
    arr.forEach((v, i) => { f[i] += v; });
  }
  const ownUse = id => {
    const o = usage?.weapons?.[id];
    if (!o) return null;
    const pve = Math.round(o.pve?.n || 0), pvp = Math.round(o.pvp?.n || 0);
    return pve + pvp ? [pve + pvp, pve, pvp] : null;
  };
  const weaponHistory = id => {
    const a = histByFamily[family(id)];
    return a && a.some(v => v > 0) ? a : null;
  };
  const historyDays = (hist?.days || []).map(d => ({ d: d.d, total: d.total }));

  await rm(path.join(OUT, 'w'), { recursive: true, force: true });
  await mkdir(path.join(OUT, 'w'), { recursive: true });

  const index = [];
  // Vendors (like Xûr) and old copies can use a different item ID for the same perk.
  // Map every plug whose name is a real weapon perk, so any version of it is recognised.
  const knownPerkNames = new Set();
  for (const g of groups.values()) for (const c of g.columns) for (const p of c.perks) knownPerkNames.add(p.name);
  let extraPerkIds = 0;
  for (const [h, it] of Object.entries(items)) {
    const n = it?.displayProperties?.name;
    if (it?.plug && n && knownPerkNames.has(n) && !perkNames[h]) { perkNames[h] = n; extraPerkIds++; }
  }
  console.log(`Mapped ${extraPerkIds} extra perk IDs`);

  // Xûr's vendor entries (he has more than one inventory), for the Xûr page
  const xurVendors = Object.entries(vendors || {})
    .filter(([, v]) => /^x[uû]r\b|strange gear/i.test(v?.displayProperties?.name || ''))
    .map(([h]) => Number(h));
  const lookup = { items: {}, perks: perkNames, xurVendors };
  const usedIds = new Set();
  const sorted = [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const g of sorted) {
    let id = slug(g.name);
    while (usedIds.has(id)) id += '-x';
    usedIds.add(id);
    for (const h of g.hashes) lookup.items[h] = [id, g.sockets[h]];

    const modes = {};
    for (const [m, map] of Object.entries(g.rolls)) {
      const list = [...map.entries()]
        .sort((a, b) => b[1].w - a[1].w || (a[0] < b[0] ? -1 : 1))
        .slice(0, MAX_ROLLS_PER_MODE);
      modes[m] = {
        rolls: list.map(([k]) => k.split(',').map(Number)),
        weights: list.map(([, r]) => r.w),
        notes: list.map(([, r]) => [...r.notes]), // indices into the weapon's notes list
      };
    }

    // Usage counts per perk index, for PvE, PvP and both combined
    const statSet = g.stats ? new Set(g.stats.list.map(s => s.h)) : null;
    const u = usageByFamily[family(id)];
    if (u) {
      const toArr = m => {
        const arr = g.idxToName.map(n => Math.round((m?.perks?.[n] || 0) * 10) / 10);
        return { n: Math.round((m?.n || 0) * 10) / 10, perks: arr };
      };
      const pve = toArr(u.pve), pvp = toArr(u.pvp);
      const all = { n: Math.round((pve.n + pvp.n) * 10) / 10, perks: pve.perks.map((v, i) => Math.round((v + pvp.perks[i]) * 10) / 10) };
      if (all.n >= 1) {
        modes.all.usage = all;
        if (pve.n >= 1) modes.pve.usage = pve;
        if (pvp.n >= 1) modes.pvp.usage = pvp;
        if (usage?.weapons?.[id]) usageLoadouts += (usage.weapons[id].pve?.n || 0) + (usage.weapons[id].pvp?.n || 0);
      }
    }

    const out = {
      id,
      name: g.name,
      type: g.type,
      tier: g.tier,
      icon: g.icon,
      screenshot: g.screenshot,
      columns: g.columns.map(c => ({
        label: c.label,
        weight: c.weight,
        perks: c.perks.map(p => {
          const o = { name: p.name, icon: p.icon, desc: p.desc };
          // Stat changes, limited to the stats this weapon shows
          const s = Object.fromEntries(Object.entries(p.inv || {}).filter(([h]) => statSet?.has(Number(h))));
          if (Object.keys(s).length) o.s = s;
          return o;
        }),
      })),
      notes: g.notes,
      craftable: g.craftable,
      sources: [...g.sources].slice(0, 8),
      activities: [...g.activities].slice(0, 8),
      hash: g.hashes[g.hashes.length - 1],
      vendors: [...g.vendors].slice(0, 8),
      frame: g.frame || '',
      element: g.element || '',
      slot: g.slot || '',
      ammo: g.ammo || '',
      stats: g.stats || null,
      history: weaponHistory(id),
      estimated: g.estimated || null,
      modes,
    };
    await writeFile(path.join(OUT, 'w', `${id}.json`), JSON.stringify(out));
    index.push({
      id, name: g.name, type: g.type, tier: g.tier, icon: g.icon,
      n: g.estimated ? 0 : modes.all.rolls.length,
      ...(g.estimated ? { est: 1 } : {}),
      ...(g.craftable ? { c: 1 } : {}),
      ...(g.frame ? { f: g.frame } : {}),
      // Damage type, slot and ammo, for the weapon finder and inventory filters
      ...(g.element ? { e: g.element } : {}),
      ...(g.slot ? { s: g.slot } : {}),
      ...(g.ammo ? { a: g.ammo } : {}),
      // Copies of this exact gun seen in matches: [all, PvE, PvP]. Used to rank guns of one type.
      ...(ownUse(id) ? { u: ownUse(id) } : {}),
    });
  }

  await writeFile(path.join(OUT, 'index.json'), JSON.stringify(index));
  await writeFile(path.join(OUT, 'history.json'), JSON.stringify({ days: historyDays }));
  await writeFile(path.join(OUT, 'lookup.json'), JSON.stringify(lookup));
  // Armor lookup for the Armor page. Its own try, so a problem here never stops the weapon data.
  try {
    await writeFile(path.join(OUT, 'armor.json'), JSON.stringify(buildArmor({ items, statDefs, itemSets, sandboxPerks })));
  } catch (e) {
    console.log('Skipping armor data:', e.message);
  }

  await writeFile(path.join(OUT, 'meta.json'), JSON.stringify({
    manifestVersion: version,
    builtAt: new Date().toISOString(),
    weapons: index.length,
    wishlistRolls: matched,
    usageLoadouts: Math.round(usageLoadouts),
  }, null, 2));
  console.log(`Wrote ${index.length} weapons to ${OUT}`);
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(err => { console.error(err); process.exit(1); });
}
