import { DataSourcePlugin } from '@grafana/data';
import { QuantBosphorusDataSource } from './datasource';
import { ConfigEditor } from './components/ConfigEditor';
import { QueryEditor } from './components/QueryEditor';
import { QuantDataSourceOptions, QuantQuery } from './types';

export const plugin = new DataSourcePlugin<
  QuantBosphorusDataSource,
  QuantQuery,
  QuantDataSourceOptions
>(QuantBosphorusDataSource)
  .setConfigEditor(ConfigEditor)
  .setQueryEditor(QueryEditor);

