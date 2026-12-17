// webpack.main.config.js
const fs = require('fs');
const path = require('path');

const { BytenodeWebpackPlugin } = require('@herberttn/bytenode-webpack-plugin');
const CopyWebpackPlugin = require('copy-webpack-plugin');
const nodeExternals = require('webpack-node-externals');
const WebpackObfuscator = require('webpack-obfuscator');

const isProduction = process.env.NODE_ENV === 'production';
const hasSecretConfig = fs.existsSync(path.resolve(__dirname, 'src/main/secret_config.js'));

module.exports = {
    mode: isProduction ? 'production' : 'development',
    target: 'electron-main',
    devtool: isProduction ? false : 'source-map',
    entry: { main: './src/main/main.js' },
    resolve: {
        alias: hasSecretConfig ? {} : {
            [path.resolve(__dirname, 'src/main/secret_config')]: false,
        },
    },
    externals: [nodeExternals()],
    output: {
        path: path.resolve(__dirname, 'dist/out/main'),
        filename: '[name].js',
    },

    module: {
        rules: [
            {
                test: /\.js$/,
                exclude: /node_modules/,
                use: {
                    loader: 'babel-loader',
                    options: {
                        presets: ['@babel/preset-env'],
                    },
                },
            },
        ],
    },

    plugins: [
        new CopyWebpackPlugin({
            patterns: [
                { from: 'package.json', to: path.resolve(__dirname, 'dist/out') },
                {
                    from: path.resolve(__dirname, 'src/assets'),
                    to: path.resolve(__dirname, 'dist/out/assets'),
                },
                {
                    // Font Awesome icons for the browser pages, which have no icon font
                    from: 'svgs/solid/{circle-notch,circle-check,circle-exclamation,folder}.svg',
                    context: path.resolve(__dirname, 'node_modules/@fortawesome/fontawesome-free'),
                    to: path.resolve(__dirname, 'dist/out/assets/svg/[name][ext]'),
                },
                {
                    from: path.resolve(__dirname, 'src/assets_export'),
                    to: path.resolve(__dirname, 'dist/out/assets_export'),
                },
                {
                    from: path.resolve(__dirname, 'src/locale'),
                    to: path.resolve(__dirname, 'dist/out/locale'),
                }
            ]
        }),

        isProduction && new WebpackObfuscator({
            stringArray: true,
            stringArrayThreshold: 1,
            stringArrayEncoding: ['rc4'],
            rotateStringArray: true,
            selfDefending: true,
            controlFlowFlattening: true,
            controlFlowFlatteningThreshold: 0.75,
            deadCodeInjection: true,
            deadCodeInjectionThreshold: 0.4,
        }, []),

        isProduction && new BytenodeWebpackPlugin({
            compileForElectron: true,
        }),
    ].filter(Boolean), // Filters out falsy values (like 'false' when not in production)

    node: {
        __dirname: false, // Important for paths in Electron main process
        __filename: false,
    },
};