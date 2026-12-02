const path = require("path");
const webpack = require("webpack");
const TerserPlugin = require("terser-webpack-plugin");
const config = {
	target: "node",
	entry: {
		extension: "./src/extension.js",
		"mcp-broker": "./src/mcp/brokerMain.js"
	},
	output: {
		path: path.resolve(__dirname, "dist"),
		filename: "[name].cjs.js",
		libraryTarget: "commonjs2",
		devtoolModuleFilenameTemplate: "../[resource-path]"
	},
	devtool: "source-map",
	externals: {
		vscode: "commonjs vscode",
		"jsonc-parser": "commonjs jsonc-parser"
	},
	resolve: {
		extensions: [".js"]
	},
	optimization: {
		minimize: true,
		minimizer: [
			new TerserPlugin({
				parallel: true,
				sourceMap: false,
				terserOptions: {
					output: {
						comments: false
					},
					compress: {
						drop_console: true,
						warnings: false
					}
				},
				extractComments: false
			})
		]
	},
	plugins: [new webpack.ProgressPlugin()]
};
module.exports = config;
