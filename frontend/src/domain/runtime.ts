export const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

export interface ModelOption {
  id: string;
  name: string;
  provider?: string;
  efforts?: string[];
  input_modalities?: string[];
  input_limit?: number;
  reasoning_modes?: string[];
  service_tiers?: Array<{ id?: string; name?: string; description?: string } | string | null>;
  additional_speed_tiers?: string[];
  service_tier?: string;
  default_effort?: string;
  /** Moving alias such as "opus" that follows its family's newest model. */
  alias?: boolean;
  [key: string]: unknown;
}

const NATURAL_SUFFIX_MODELS = new Set(['o3-mini-high', 'o4-mini-high']);
const MODEL_EFFORT_SUFFIX = new RegExp(`^(.+)[-_](${EFFORTS.join('|')})$`, 'i');
export const matchModelEffortSuffix = (model: string) => model.match(MODEL_EFFORT_SUFFIX);

export function splitModelEffort(
  model: string,
  separateEffort = '',
): { model: string; effort: string } {
  const value = String(model || '').trim();
  const separate = String(separateEffort || '')
    .trim()
    .toLowerCase();
  const match = matchModelEffortSuffix(value);
  if (
    match &&
    !NATURAL_SUFFIX_MODELS.has(value.toLowerCase()) &&
    (!separate || EFFORTS.includes(separate as Effort))
  )
    return { model: match[1], effort: separate || match[2].toLowerCase() };
  return { model: value, effort: separate };
}

export function compactModelLabel(value: string): string {
  return String(value || '')
    .replace(/^(?:openai|anthropic|google|xai|ollama|openrouter)[/:]/i, '')
    .replace(/-\d{4}-\d{2}-\d{2}$/i, '');
}

function advertisedEfforts(model: ModelOption | undefined): string[] | undefined {
  return (
    model?.efforts ||
    (Array.isArray(model?.reasoning_efforts) ? model.reasoning_efforts : undefined)
  );
}

export function supportedEfforts(model: ModelOption | undefined): string[] {
  const values = advertisedEfforts(model);
  return ['', ...new Set((values?.length ? values : EFFORTS).map(String).filter(Boolean))];
}

function effectiveEffort(effort: string, values: string[] | undefined): string {
  return !values?.length || values.includes(effort) ? effort : '';
}

export function defaultProvider(providers: ModelOption[]): ModelOption | undefined {
  return providers.find((provider) => provider.is_default === true) || providers[0];
}

export function defaultModel(provider: ModelOption | undefined): string {
  const configured = String(provider?.default_model || '').trim();
  if (configured) return configured;
  const models = Array.isArray(provider?.models) ? provider.models : [];
  const first = models.find(
    (model) => typeof model === 'string' || (model && typeof model === 'object'),
  );
  return typeof first === 'string'
    ? first
    : String((first as { id?: unknown } | undefined)?.id || '');
}

export function supportsReasoningMode(model: ModelOption | undefined, mode: string): boolean {
  return Boolean(model?.reasoning_modes?.includes(mode));
}

export const FAST_TIER = 'priority';
export const ULTRAFAST_TIER = 'ultrafast';

export function normalizeServiceTier(value: unknown): string {
  const tier = String(value || '').trim();
  switch (tier.toLowerCase()) {
    case 'fast':
    case FAST_TIER:
      return FAST_TIER;
    case ULTRAFAST_TIER:
      return ULTRAFAST_TIER;
    default:
      return tier;
  }
}

export interface SpeedTier {
  id: string;
  name: string;
  description: string;
}

export function speedTierName(id: string): string {
  if (id === FAST_TIER) return 'Fast';
  if (id === ULTRAFAST_TIER) return 'Ultrafast';
  return id || 'Standard';
}

export function modelSpeedTiers(model: ModelOption | undefined): SpeedTier[] {
  const tiers = new Map<string, SpeedTier>();
  for (const entry of [...(model?.service_tiers || []), ...(model?.additional_speed_tiers || [])]) {
    const info = typeof entry === 'string' ? { id: entry } : entry;
    const id = normalizeServiceTier(info?.id);
    if (!id || tiers.has(id)) continue;
    tiers.set(id, {
      id,
      name: info?.name?.trim() || speedTierName(id),
      description: info?.description || '',
    });
  }
  const rank = (id: string) => (id === FAST_TIER ? 0 : id === ULTRAFAST_TIER ? 1 : 2);
  return [...tiers.values()].sort((a, b) => rank(a.id) - rank(b.id));
}

export function resolveSpeedTier(tiers: SpeedTier[], preferred: string): string {
  if (tiers.some(({ id }) => id === preferred)) return preferred;
  if (preferred === ULTRAFAST_TIER && tiers.some(({ id }) => id === FAST_TIER)) return FAST_TIER;
  return '';
}

export function isSpeedTier(tier: string): boolean {
  return tier === FAST_TIER || tier === ULTRAFAST_TIER;
}

export function selectableSpeedTiers(model: ModelOption | undefined): SpeedTier[] {
  return modelSpeedTiers(model).filter(({ id }) => isSpeedTier(id));
}

export function configuredServiceTier(provider: ModelOption | undefined): string {
  return normalizeServiceTier(provider?.service_tier);
}

export function runtimeSpeedOptions(
  model: ModelOption | undefined,
  providerTier: string,
  chatGPT: boolean,
): SpeedTier[] {
  if (providerTier && (!chatGPT || !isSpeedTier(providerTier))) return [];
  if (!model && providerTier) {
    // let the user clear a configured speed even if discovery failed
    return [{ id: providerTier, name: speedTierName(providerTier), description: '' }];
  }
  return selectableSpeedTiers(model);
}

export function isChatGPTProvider(provider: ModelOption | undefined, fallbackID: string): boolean {
  return provider?.type === 'chatgpt' || (provider?.id || fallbackID) === 'chatgpt';
}

export type ModelLookup = (id: string) => ModelOption | undefined;

export function resolveRuntimeModel(
  rawModel: string,
  effort: string,
  lookup: ModelLookup,
  chatGPT: boolean,
): { model: string; effort: string; info?: ModelOption; suffixTier?: string } {
  const value = rawModel.trim();
  const separate = effort.trim().toLowerCase();
  const exact = lookup(value);
  if (exact) return { model: value, effort: separate, info: exact };
  const speed = chatGPT ? /^(.+)-(fast|ultrafast)$/.exec(value) : null;
  if (speed) {
    const candidate = resolveRuntimeModel(speed[1], effort, lookup, false);
    const tier = normalizeServiceTier(speed[2]);
    if (selectableSpeedTiers(candidate.info).some(({ id }) => id === tier)) {
      return { ...candidate, suffixTier: tier };
    }
    return { model: value, effort: separate };
  }
  const split = splitModelEffort(value, separate);
  return { ...split, info: lookup(split.model) };
}

export interface RuntimeSelection {
  provider: string;
  model: string;
  effort: string;
  reasoningMode: string;
  speedTier?: string;
}
export function applyRuntimeToRequest(
  body: Record<string, unknown>,
  active: Partial<RuntimeSelection>,
  selected: RuntimeSelection,
  lookup: ModelLookup = () => undefined,
  providerInfo?: ModelOption,
): void {
  const provider = selected.provider;
  const chatGPT = isChatGPTProvider(providerInfo, provider || active.provider || '');
  const previous = resolveRuntimeModel(active.model || '', active.effort || '', lookup, chatGPT);
  const target = resolveRuntimeModel(
    selected.model ||
      (!provider || provider === active.provider ? active.model || '' : '') ||
      defaultModel(providerInfo),
    selected.effort,
    lookup,
    chatGPT,
  );
  const values = advertisedEfforts(target.info);
  const effort = effectiveEffort(selected.model ? target.effort : selected.effort, values);
  if (selected.model && target.model) body.model = target.model;
  const differs =
    (provider && provider !== active.provider) ||
    (selected.model && target.model !== previous.model) ||
    (effort && effort !== active.effort);
  if (provider || active.provider || differs)
    body.provider = provider || active.provider || undefined;
  const requestEffort = effort || (!differs && effectiveEffort(previous.effort, values));
  if (requestEffort) body.reasoning_effort = requestEffort;
  if (differs) body.model_swap = { mode: 'auto', fallback: 'handover' };
  if (supportsReasoningMode(target.info, selected.reasoningMode))
    body.reasoning = { mode: selected.reasoningMode === 'pro' ? 'pro' : 'standard' };
  const providerTier = configuredServiceTier(providerInfo);
  if (providerTier && (selected.speedTier === undefined || !chatGPT || !isSpeedTier(providerTier)))
    return;
  const tiers = runtimeSpeedOptions(target.info, providerTier, chatGPT);
  if (tiers.length || (chatGPT && target.info))
    body.service_tier = resolveSpeedTier(tiers, selected.speedTier ?? target.suffixTier ?? '');
}
