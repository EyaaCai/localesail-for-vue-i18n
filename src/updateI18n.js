const { registerCommand, workspace, window } = require('./utils/vs');
const { operation } = require('./utils/constant');
const updateJson = require('./lib/updateJson');
module.exports = context => {
    context.subscriptions.push(
        registerCommand(operation.updateI18n.cmd, async uri => {
            const editor = uri && uri.path ? {
                document: await workspace.openTextDocument(uri),
                viewColumn: (window.activeTextEditor && window.activeTextEditor.viewColumn) || 1,
            } : undefined;
            return updateJson({ editor, context });
        })
    );
};
