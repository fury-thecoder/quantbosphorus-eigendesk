/**
 * Minimal browser-only shim for @grafana/data so all 5 authentic Grafana Panel components
 * (`EigenDesk3DPanel`, `LobMicrostructurePanel`, `MarketTopologyPanel`, `QuantLabAiPanel`,
 * `DerivativesFlowPanel`) and `@quantbosphorus/quant-core` compile cleanly into a lean
 * standalone web bundle suitable for Render's 512 MB Free tier.
 */

export enum FieldType {
  time = 'time',
  number = 'number',
  string = 'string',
  boolean = 'boolean',
  other = 'other',
}

export enum LoadingState {
  NotStarted = 'NotStarted',
  Loading = 'Loading',
  Streaming = 'Streaming',
  Done = 'Done',
  Error = 'Error',
}

export class BusEventWithPayload<T = unknown> {
  static type = 'bus-event';
  readonly type: string;
  readonly payload: T;

  constructor(payload: T) {
    this.type = (this.constructor as typeof BusEventWithPayload).type;
    this.payload = payload;
  }
}

export interface BusEventBase {
  readonly type: string;
  readonly payload?: any;
}

export interface EventBus {
  publish<T extends BusEventBase>(event: T): void;
  subscribe<T extends BusEventBase>(
    typeFilter: { type: string; new (...args: any[]): T },
    handler: (event: T) => void
  ): { unsubscribe: () => void };
  getStream<T extends BusEventBase>(typeFilter: { type: string; new (...args: any[]): T }): any;
  removeAllListeners(): void;
  newScopedBus(key: string, filter?: any): EventBus;
}

export class BrowserEventBus implements EventBus {
  private listeners = new Map<string, Set<(event: any) => void>>();

  publish<T extends BusEventBase>(event: T): void {
    const bucket = this.listeners.get(event.type);
    if (!bucket) return;
    bucket.forEach((fn) => {
      try {
        fn(event);
      } catch {
        // isolate subscriber errors
      }
    });
  }

  subscribe<T extends BusEventBase>(
    typeFilter: { type: string; new (...args: any[]): T },
    handler: (event: T) => void
  ): { unsubscribe: () => void } {
    const key = typeFilter.type;
    let bucket = this.listeners.get(key);
    if (!bucket) {
      bucket = new Set();
      this.listeners.set(key, bucket);
    }
    bucket.add(handler);
    return {
      unsubscribe: () => {
        bucket?.delete(handler);
      },
    };
  }

  getStream<T extends BusEventBase>(typeFilter: { type: string; new (...args: any[]): T }): any {
    return {
      subscribe: (handler: (event: T) => void) => this.subscribe(typeFilter, handler),
    };
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }

  newScopedBus(_key: string, _filter?: any): EventBus {
    return this;
  }
}

export interface DataFrameField {
  name: string;
  type: FieldType;
  values: any[];
  config: Record<string, any>;
}

export interface DataFrame {
  name?: string;
  refId?: string;
  fields: DataFrameField[];
  length: number;
  meta?: {
    custom?: Record<string, any>;
  };
}

export interface PanelData {
  state: LoadingState;
  series: DataFrame[];
  timeRange: {
    from: number;
    to: number;
    raw: { from: string; to: string };
  };
}

export interface PanelProps<TOptions = any> {
  id: number;
  data: PanelData;
  timeRange: PanelData['timeRange'];
  timeZone: string;
  options: TOptions;
  onOptionsChange: (options: TOptions) => void;
  transparent: boolean;
  width: number;
  height: number;
  fieldConfig: { defaults: Record<string, unknown>; overrides: unknown[] };
  onFieldConfigChange: (config: any) => void;
  replaceVariables: (value: string) => string;
  onChangeTimeRange: (timeRange: any) => void;
  renderCounter: number;
  title: string;
  eventBus: EventBus;
}

export function createPanelDataFromCustom(
  customMeta: Record<string, unknown>,
  name = 'QuantBosphorus'
): PanelData {
  const now = Date.now();
  return {
    state: LoadingState.Streaming,
    timeRange: {
      from: now - 3600_000,
      to: now,
      raw: { from: 'now-1h', to: 'now' },
    },
    series: [
      {
        name,
        refId: 'A',
        fields: [{ name: 'time', type: FieldType.time, values: [now], config: {} }],
        length: 1,
        meta: { custom: customMeta },
      },
    ],
  };
}

/**
 * Builds Grafana PanelProps compatible with both the standalone browser shim (webpack)
 * and the real `@grafana/data` types during Jest/ts-jest runs.
 */
export function buildGrafanaPanelProps<TOptions>(params: {
  id: number;
  title: string;
  width: number;
  height: number;
  options: TOptions;
  customMeta: Record<string, unknown>;
  eventBus: EventBus;
  onOptionsChange?: (next: TOptions) => void;
  renderCounter?: number;
}): any {
  const data = createPanelDataFromCustom(params.customMeta, params.title);
  const props: PanelProps<TOptions> = {
    id: params.id,
    title: params.title,
    data,
    timeRange: data.timeRange,
    timeZone: 'browser',
    options: params.options,
    onOptionsChange: params.onOptionsChange || (() => {}),
    transparent: false,
    width: Math.max(240, Math.floor(params.width)),
    height: Math.max(220, Math.floor(params.height)),
    fieldConfig: { defaults: {}, overrides: [] },
    onFieldConfigChange: () => {},
    replaceVariables: (v) => v,
    onChangeTimeRange: () => {},
    renderCounter: params.renderCounter ?? 0,
    eventBus: params.eventBus,
  };
  return props;
}
