import { describe, expect, it } from 'vitest';
import {
  applyRuntimeToRequest,
  splitModelEffort,
  modelSpeedTiers,
  resolveRuntimeModel,
  type ModelOption,
  supportsReasoningMode,
} from './runtime';

it.each([
  ['model_XHIGH', '', 'model', 'xhigh'],
  ['model-high', ' MAX ', 'model', 'max'],
  ['model-high', 'custom', 'model-high', 'custom'],
  ['o3-mini-high', '', 'o3-mini-high', ''],
  ['-high', '', '-high', ''],
])('splits reasoning effort from %s with explicit effort %j', (input, explicit, model, effort) => {
  expect(splitModelEffort(input, explicit)).toEqual({ model, effort });
});

const catalog =
  (...models: ModelOption[]) =>
  (id: string) =>
    models.find((model) => model.id === id);

describe('runtime request selection', () => {
  it('omits reasoning.mode unless the selected model advertises support', () => {
    const body: Record<string, unknown> = {};

    applyRuntimeToRequest(
      body,
      {},
      {
        provider: 'chatgpt',
        model: 'gpt-5.6-sol',
        effort: 'high',
        reasoningMode: 'standard',
        speedTier: '',
      },
      catalog({
        id: 'gpt-5.6-sol',
        name: 'gpt-5.6-sol',
        provider: 'chatgpt',
        efforts: ['low', 'medium', 'high'],
      }),
    );

    expect(body).not.toHaveProperty('reasoning');
  });

  it('sends reasoning.mode when model metadata explicitly advertises it', () => {
    const model = {
      id: 'gpt-5.6-sol',
      name: 'gpt-5.6-sol',
      provider: 'openai',
      reasoning_modes: ['standard', 'pro'],
    };
    const body: Record<string, unknown> = {};

    expect(supportsReasoningMode(model, 'standard')).toBe(true);
    applyRuntimeToRequest(
      body,
      {},
      {
        provider: 'openai',
        model: 'gpt-5.6-sol',
        effort: 'high',
        reasoningMode: 'standard',
        speedTier: '',
      },
      catalog(model),
    );

    expect(body.reasoning).toEqual({ mode: 'standard' });
  });
  it('sends priority service tier only for models that advertise fast mode', () => {
    const model = {
      id: 'gpt-5.6-sol',
      name: 'gpt-5.6-sol',
      service_tiers: [{ id: 'priority', name: 'fast' }],
    };
    const body: Record<string, unknown> = {};

    expect(modelSpeedTiers(model).map(({ id }) => id)).toEqual(['priority']);
    applyRuntimeToRequest(
      body,
      {},
      {
        provider: 'chatgpt',
        model: model.id,
        effort: 'medium',
        reasoningMode: 'standard',
        speedTier: 'priority',
      },
      catalog(model),
    );

    expect(body.service_tier).toBe('priority');
  });

  it('sends an explicit service-tier clear when fast mode is off', () => {
    const model = {
      id: 'gpt-5.6-sol',
      name: 'gpt-5.6-sol',
      additional_speed_tiers: ['fast'],
    };
    const body: Record<string, unknown> = {};

    applyRuntimeToRequest(
      body,
      {},
      {
        provider: 'chatgpt',
        model: model.id,
        effort: 'medium',
        reasoningMode: 'standard',
        speedTier: '',
      },
      catalog(model),
    );

    expect(body.service_tier).toBe('');
  });

  it.each([
    [['fast', 'ultrafast'], 'ultrafast', 'ultrafast'],
    [['fast'], 'ultrafast', 'priority'],
    [[], 'ultrafast', ''],
    [['ultrafast'], 'priority', ''],
  ])('resolves the wire speed for tiers %j and preference %s', (tiers, speedTier, expected) => {
    const body: Record<string, unknown> = {};
    applyRuntimeToRequest(
      body,
      {},
      {
        provider: 'chatgpt',
        model: 'model',
        effort: '',
        reasoningMode: 'standard',
        speedTier,
      },
      catalog({ id: 'model', name: 'Model', additional_speed_tiers: tiers }),
    );
    expect(body.service_tier).toBe(expected);
  });

  it('keeps current tier names and descriptions and orders known tiers before other tiers', () => {
    expect(
      modelSpeedTiers({
        id: 'chatgpt',
        name: 'ChatGPT',
        service_tiers: [
          { id: 'extra' },
          { id: ' ULTRAFAST ', description: 'Low latency' },
          { id: 'priority', name: 'Fast Lane' },
        ],
        additional_speed_tiers: ['fast', 'other'],
      }),
    ).toEqual([
      { id: 'priority', name: 'Fast Lane', description: '' },
      { id: 'ultrafast', name: 'Ultrafast', description: 'Low latency' },
      { id: 'extra', name: 'extra', description: '' },
      { id: 'other', name: 'other', description: '' },
    ]);
  });

  it.each([
    ['chatgpt', 'fast', undefined],
    ['chatgpt', 'UltraFast', undefined],
    ['chatgpt', 'flex', ''],
    ['chatgpt', 'scale', ''],
    ['chatgpt', 'default', ''],
    ['openai', 'fast', ''],
  ])('inherits %s tier %s with preference %j', (provider, service_tier, speedTier) => {
    const body = {};
    const model = { id: 'sol', name: 'Sol', additional_speed_tiers: ['fast', 'ultrafast'] };
    applyRuntimeToRequest(
      body,
      {},
      { provider, model: model.id, effort: '', reasoningMode: '', speedTier },
      catalog(model),
      { id: provider, name: provider, service_tier },
    );
    expect(body).not.toHaveProperty('service_tier');
  });

  it.each([
    ['fast', '', ''],
    ['fast', 'ultrafast', 'priority'],
    ['ultrafast', '', ''],
    ['ultrafast', 'priority', 'priority'],
  ])(
    'resolves ChatGPT %s with preference %j without a catalog',
    (service_tier, speedTier, expected) => {
      const body = {};
      applyRuntimeToRequest(
        body,
        {},
        { provider: 'chatgpt', model: 'sol', effort: '', reasoningMode: '', speedTier },
        catalog(),
        { id: 'chatgpt', name: 'ChatGPT', service_tier },
      );
      expect(body).toHaveProperty('service_tier', expected);
    },
  );

  it('uses literal catalog rows for both the wire model and its speed capabilities', () => {
    const lookup = catalog(
      { id: 'custom', name: 'Base', efforts: ['high'], additional_speed_tiers: ['fast'] },
      { id: 'custom-high', name: 'Literal', additional_speed_tiers: ['ultrafast'] },
    );
    const selected = {
      provider: 'chatgpt',
      model: 'custom-high',
      effort: '',
      reasoningMode: '',
      speedTier: 'ultrafast',
    };
    const body = {};
    expect(resolveRuntimeModel(selected.model, '', lookup, true).info?.name).toBe('Literal');
    applyRuntimeToRequest(body, { provider: 'chatgpt', model: 'custom' }, selected, lookup);
    expect(body).toMatchObject({
      model: 'custom-high',
      service_tier: 'ultrafast',
      model_swap: expect.anything(),
    });
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it.each([
    ['fast', 'priority'],
    ['ultrafast', 'ultrafast'],
  ])(
    'looks up the active or configured -%s suffix and respects an explicit Standard selection',
    (suffix, tier) => {
      const lookup = catalog({
        id: 'sol',
        name: 'Sol',
        additional_speed_tiers: ['fast', 'ultrafast'],
      });
      const suffixed = `sol-${suffix}`;
      const provider = { id: 'chatgpt', name: 'ChatGPT', default_model: suffixed };
      const selected = { provider: '', model: '', effort: '', reasoningMode: '' };
      const body = {};
      applyRuntimeToRequest(body, {}, selected, lookup, provider);
      expect(body).toHaveProperty('service_tier', tier);
      applyRuntimeToRequest(
        body,
        { provider: 'chatgpt', model: suffixed },
        { ...selected, speedTier: '' },
        lookup,
        provider,
      );
      expect(body).toHaveProperty('service_tier', '');
      expect(body).not.toHaveProperty('model');
    },
  );

  it('drops unsupported reasoning_effort when model metadata advertises its supported efforts', () => {
    const model = {
      id: 'claude-opus-5-5',
      name: 'claude-opus-5-5',
      provider: 'agy-bin',
      efforts: ['low', 'medium', 'high'],
    };
    const body: Record<string, unknown> = {};

    applyRuntimeToRequest(
      body,
      {},
      {
        provider: 'agy-bin',
        model: model.id,
        effort: 'xhigh',
        reasoningMode: 'standard',
        speedTier: '',
      },
      catalog(model),
    );

    expect(body.model).toBe('claude-opus-5-5');
    expect(body).not.toHaveProperty('reasoning_effort');
  });

  it('preserves supported reasoning_effort when model metadata advertises it', () => {
    const model = {
      id: 'gemini-4-neon',
      name: 'gemini-4-neon',
      provider: 'agy-bin',
      efforts: ['low', 'medium', 'high', 'xhigh'],
    };
    const body: Record<string, unknown> = {};

    applyRuntimeToRequest(
      body,
      {},
      {
        provider: 'agy-bin',
        model: model.id,
        effort: 'xhigh',
        reasoningMode: 'standard',
        speedTier: '',
      },
      catalog(model),
    );

    expect(body.model).toBe('gemini-4-neon');
    expect(body.reasoning_effort).toBe('xhigh');
  });
});
