const path = require('path');
const fs = require('fs');
const webpack = require('webpack');
const CopyWebpackPlugin = require('copy-webpack-plugin');

/**
 * Shared Grafana 10/11 AMD Webpack builder for QuantBosphorus / EigenDesk plugins.
 * Externalizes React & Grafana runtime singletons while bundling Three.js and quant-core
 * directly into a clean single-file dist/module.js AMD bundle.
 */
function createPluginWebpackConfig(pluginDir) {
  const rootDir = path.resolve(__dirname, '..');
  const quantCoreSrc = path.resolve(rootDir, 'packages/quant-core/src');
  const srcDir = path.resolve(pluginDir, 'src');
  const distDir = path.resolve(pluginDir, 'dist');

  const copyPatterns = [
    { from: path.resolve(srcDir, 'plugin.json'), to: path.resolve(distDir, 'plugin.json') },
  ];

  const imgDir = path.resolve(srcDir, 'img');
  if (fs.existsSync(imgDir)) {
    copyPatterns.push({ from: imgDir, to: path.resolve(distDir, 'img') });
  }

  const readmeFile = path.resolve(pluginDir, 'README.md');
  if (fs.existsSync(readmeFile)) {
    copyPatterns.push({ from: readmeFile, to: path.resolve(distDir, 'README.md') });
  }

  return {
    mode: 'production',
    target: 'web',
    context: pluginDir,
    entry: path.resolve(srcDir, 'module.ts'),
    output: {
      path: distDir,
      filename: 'module.js',
      library: {
        type: 'amd',
      },
      publicPath: '',
      clean: true,
    },
    externals: [
      'lodash',
      'react',
      'react-dom',
      '@grafana/data',
      '@grafana/ui',
      '@grafana/runtime',
      '@emotion/css',
      '@emotion/react',
      'rxjs',
      'rxjs/operators',
    ],
    resolve: {
      extensions: ['.ts', '.tsx', '.js', '.jsx'],
      alias: {
        '@quantbosphorus/quant-core': path.resolve(quantCoreSrc, 'index.ts'),
      },
      modules: [
        path.resolve(rootDir, 'node_modules'),
        path.resolve(pluginDir, 'node_modules'),
        'node_modules',
      ],
    },
    module: {
      rules: [
        {
          test: /\.tsx?$/,
          include: [srcDir, quantCoreSrc],
          use: [
            {
              loader: require.resolve('ts-loader'),
              options: {
                transpileOnly: true,
                configFile: path.resolve(pluginDir, 'tsconfig.json'),
              },
            },
          ],
        },
        {
          test: /\.css$/,
          use: [require.resolve('style-loader'), require.resolve('css-loader')],
        },
      ],
    },
    plugins: [
      new webpack.optimize.LimitChunkCountPlugin({
        maxChunks: 1,
      }),
      new CopyWebpackPlugin({
        patterns: copyPatterns,
      }),
    ],
    performance: {
      hints: false,
    },
    devtool: 'source-map',
  };
}

module.exports = { createPluginWebpackConfig };

