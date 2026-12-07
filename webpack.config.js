"use strict";

const path = require("path");

/**@type {import('webpack').Configuration}*/
const config = {
    target: "node",

    entry: "./src/extension.ts",

    output: {
        path: path.resolve(__dirname, "dist"),
        filename: "extension.js",
        libraryTarget: "commonjs2",
        devtoolModuleFilenameTemplate: "../[resource-path]"
    },

    devtool: "source-map",

    externals: {
        vscode: "commonjs vscode"
    },

    resolve: {
        extensions: [".ts", ".js"]
    },

    module: {
        rules: [
            {
                test: /\.ts$/,
                exclude: /node_modules/,
                use: [
                    {
                        loader: "ts-loader"
                    }
                ]
            },
            {
                test: /\.node$/,
                use: "node-loader"
            }
        ]
    },

    node: {
        __dirname: false
    }
};

/**
 * The `magnus` command, shipped inside the extension. It has no dependency on
 * VS Code, so it gets its own bundle that plain Node can run.
 */
const cliConfig = {
    ...config,
    entry: "./src/cli/index.ts",
    output: {
        path: path.resolve(__dirname, "dist"),
        filename: "cli.js",
        devtoolModuleFilenameTemplate: "../[resource-path]"
    },
    externals: {}
};

module.exports = [config, cliConfig];
