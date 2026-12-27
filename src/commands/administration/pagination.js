const { SlashCommandBuilder, PermissionFlagsBits } = require('discord.js');
const { configOf } = require('../../services/roleAutomationService');
const boundedList = require('../../utils/boundedList');
const { fetchReadableMessage } = require('../../utils/messageAccess');
const addSubcommands = require('../../utils/common/addSubcommands');

const message = sub => sub.addStringOption(option => option.setName('message').setDescription('Message link or ID').setRequired(true));
const script = sub => sub.addStringOption(option => option.setName('script').setDescription('Embed script for the page').setRequired(true).setMaxLength(6000));
const page = sub => sub.addIntegerOption(option => option.setName('page').setDescription('One-based page number').setRequired(true).setMinValue(1).setMaxValue(10));

module.exports = {
    data: addSubcommands(
        new SlashCommandBuilder().setName('pagination').setDescription('Manage durable paginated embeds')
            .setDefaultMemberPermissions(PermissionFlagsBits.ManageMessages).setDMPermission(false),
        [
            ['set', 'Register a ByteBot embed message', message],
            ['add', 'Append an embed page', message, script],
            ['update', 'Update an embed page', message, page, script],
            ['remove', 'Remove one embed page', message, page],
            ['delete', 'Delete pagination from a message', message],
            ['reset', 'Delete every pagination in this server', sub =>
                sub.addBooleanOption(option => option.setName('confirm').setDescription('Confirm permanent removal').setRequired(true))],
            ['list', 'List paginated embeds'],
            ['restorereactions', 'Restore navigation reactions', message]
        ]
    ),
    permissions: [PermissionFlagsBits.ManageMessages], cooldown: 2, longRunning: true, deferEphemeral: true,
    async execute(interaction, client) {
        const service = client.richContentService;
        const action = interaction.options.getSubcommand();
        if (action === 'list') {
            const lines = service.listPagination(interaction.guildId).map(rule => {
                const config = configOf(rule);
                return `https://discord.com/channels/${interaction.guildId}/${config.channelId}/${rule.key} — ${config.pages.length} pages`;
            });
            return interaction.editReply({ content: boundedList(lines, 'No paginated embeds configured.'), allowedMentions: { parse: [] } });
        }
        if (action === 'reset') {
            if (!interaction.options.getBoolean('confirm')) return interaction.editReply('Reset cancelled; confirmation was not provided.');
            return interaction.editReply(`Removed ${service.resetPagination(interaction.guildId)} pagination(s).`);
        }
        const target = await fetchReadableMessage(interaction, interaction.options.getString('message'), [PermissionFlagsBits.ManageMessages]);
        if (!target) return interaction.editReply('That message was not found or is not accessible.');
        if (action === 'set') { await service.setupPagination(target, interaction.user.id); return interaction.editReply(`Pagination enabled for ${target.url}.`); }
        if (action === 'add') {
            const count = await service.addPaginationPage(target, interaction.options.getString('script'));
            return interaction.editReply(`Added page ${count} to ${target.url}.`);
        }
        if (action === 'update') {
            const pageNumber = interaction.options.getInteger('page');
            await service.updatePaginationPage(target, pageNumber, interaction.options.getString('script'));
            return interaction.editReply(`Updated page ${pageNumber} in ${target.url}.`);
        }
        if (action === 'remove') {
            const pageNumber = interaction.options.getInteger('page');
            await service.removePaginationPage(target, pageNumber);
            return interaction.editReply(`Removed page ${pageNumber} from ${target.url}.`);
        }
        if (action === 'delete') { await service.deletePagination(target); return interaction.editReply(`Removed pagination from ${target.url}.`); }
        await service.restorePaginationReactions(target);
        return interaction.editReply(`Restored navigation reactions on ${target.url}.`);
    }
};
