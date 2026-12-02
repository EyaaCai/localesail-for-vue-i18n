const { registerCommand, workspace, window } = require('./utils/vs');
const { operation } = require('./utils/constant');
const replaceWithI18nKeys = require('./lib/replaceWithI18nKeys');

module.exports = context => {
    const commandIds = [
        operation.replaceWithI18nKeys.cmd,
        ...(operation.replaceWithI18nKeys.aliases || []),
    ];
    const handler = async uri => {
        const editor = uri && uri.path ? {
            document: await workspace.openTextDocument(uri),
            viewColumn: (window.activeTextEditor && window.activeTextEditor.viewColumn) || 1,
        } : undefined;
        return replaceWithI18nKeys({ editor, context });
    };

    commandIds.forEach(commandId => {
        context.subscriptions.push(registerCommand(commandId, handler));
    });
};
