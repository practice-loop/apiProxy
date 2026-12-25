// Keep a small, provider-independent allowlist. Catalog descriptions, internal
// identifiers and other upstream metadata must not appear on public aliases.
const known = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const anthropicLevels = ['low', 'medium', 'high', 'xhigh', 'max'];

export function readModelEfforts(entry) {
  if (!entry || typeof entry !== 'object' || entry.reasoning === false) return null;
  const capability = entry.capabilities?.effort;
  if (capability?.supported === false) return null;
  const advertised = [entry.supported_reasoning_efforts, entry.supported_reasoning_levels,
    entry.reasoning_efforts, entry.reasoning?.efforts, entry.capabilities?.reasoning_efforts].find(Array.isArray);
  let levels;
  if (advertised) {
    const values = new Set(advertised.map(item => typeof item === 'string' ? item : item?.effort ?? item?.level));
    levels = known.filter(level => values.has(level));
  } else if (capability) {
    levels = anthropicLevels.filter(level => capability[level] === true || capability[level]?.supported === true);
  } else if (entry.thinkingLevelMap && typeof entry.thinkingLevelMap === 'object') {
    const values = new Set(['off', ...known].map(level => entry.thinkingLevelMap[level]));
    levels = known.filter(level => values.has(level));
  }
  if (!levels?.length) return null;
  const preferred = entry.default_reasoning_level ?? entry.default_reasoning_effort;
  return { levels, preferred: levels.includes(preferred) ? preferred : null };
}

export function publicModelCatalog(rows) {
  // Do not advertise an effort that could disappear on the next weighted call.
  const aliases = new Map();
  for (const { id, effort_metadata } of rows) {
    const current = aliases.get(id);
    if (current === null) continue;
    const next = effort_metadata ? JSON.parse(effort_metadata) : null;
    if (!next || !current) aliases.set(id, next);
    else {
      current.levels = current.levels.filter(level => next.levels.includes(level));
      if (current.preferred !== next.preferred) current.preferred = null;
    }
  }
  return [...aliases.keys()].sort().map(id => {
    const model = { id, object: 'model', created: 0, owned_by: 'gateway' };
    const info = aliases.get(id);
    if (info?.levels.length) {
      model.reasoning = info.levels.some(level => level !== 'none');
      model.supported_reasoning_efforts = info.levels;
      model.supported_reasoning_levels = info.levels.map(effort => ({ effort, description: effort }));
      if (info.preferred && info.levels.includes(info.preferred)) {
        model.default_reasoning_level = info.preferred;
        model.default_reasoning_effort = info.preferred;
      }
    }
    return model;
  });
}
