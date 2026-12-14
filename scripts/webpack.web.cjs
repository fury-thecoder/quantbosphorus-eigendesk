const path = require('path');

const rootDir = path.resolve(__dirname, '..');

module.exports = {
  mode: 'production',
  entry: path.resolve(rootDir, 'web/src/index.tsx'),
  output: {
    filename: 'app.js',
    path: path.resolve(rootDir, 'web/dist'),
    clean: true,
  },
  resolve: {
    extensions: ['.ts', '.tsx', '.js', '.jsx'],
    alias: {
      '@quantbosphorus/quant-core': path.resolve(rootDir, 'packages/quant-core/src/index.ts'),
      '@grafana/data': path.resolve(rootDir, 'web/src/grafanaDataBrowserShim.ts'),
    },
  },
  module: {
    rules: [
      {
        test: /\.tsx?$/,
        exclude: /node_modules/,
        use: {
          loader: 'ts-loader',
          options: {
            configFile: path.resolve(rootDir, 'web/tsconfig.json'),
            transpileOnly: true,
          },
        },
      },
      {
        test: /\.css$/,
        use: ['style-loader', 'css-loader'],
      },
    ],
  },
  performance: {
    hints: false,
  },
};
