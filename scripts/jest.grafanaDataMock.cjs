class BusEventWithPayload {
  constructor(payload) {
    this.payload = payload;
    this.type = this.constructor.type || 'event';
  }
}

class MutableDataFrame {
  constructor(init = {}) {
    this.refId = init.refId;
    this.name = init.name;
    this.meta = init.meta;
    this.fields = (init.fields || []).map((f) => ({
      name: f.name,
      type: f.type,
      values: Array.isArray(f.values) ? [...f.values] : [],
      config: f.config || {},
    }));
    this.length = this.fields[0]?.values?.length || 0;
  }
}

class DataSourceApi {
  constructor(instanceSettings) {
    this.name = instanceSettings?.name || 'mock';
    this.id = instanceSettings?.id || 1;
    this.type = instanceSettings?.type || 'mock';
    this.uid = instanceSettings?.uid || 'mock';
  }
}

class DataSourcePlugin {
  constructor(DataSourceClass) {
    this.DataSourceClass = DataSourceClass;
  }
  setConfigEditor() {
    return this;
  }
  setQueryEditor() {
    return this;
  }
}

class PanelPlugin {
  constructor(panel) {
    this.panel = panel;
  }
  setPanelOptions() {
    return this;
  }
}

module.exports = {
  BusEventWithPayload,
  MutableDataFrame,
  DataSourceApi,
  DataSourcePlugin,
  PanelPlugin,
  FieldType: {
    time: 'time',
    number: 'number',
    string: 'string',
    boolean: 'boolean',
    other: 'other',
  },
  LoadingState: {
    NotStarted: 'NotStarted',
    Loading: 'Loading',
    Streaming: 'Streaming',
    Done: 'Done',
    Error: 'Error',
  },
};

