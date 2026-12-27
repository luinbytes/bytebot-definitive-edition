const { SlashCommandBuilder, PermissionFlagsBits, ChannelType } = require('discord.js');
const { and, eq } = require('drizzle-orm');
const { db } = require('../../database');
const { autoResponses } = require('../../database/schema');
const { createAutoResponder, validateResponderRoleAuthority, MAX_AUTO_RESPONDERS } = require('../../services/autoResponderService');
const config = require('../../utils/config');
const embeds = require('../../utils/embeds');
const { paginateArray, sendPaginatedMessage } = require('../../utils/paginationUtil');

const LIST_PAGE_SIZE = 8;

const data = new SlashCommandBuilder().setName('autoresponder').setDescription('Manage automatic replies to keywords')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild).setDMPermission(false);
const trigger = option => option.setName('trigger').setDescription('Pick a responder, or type its trigger or #ID')
    .setRequired(true).setMinLength(1).setMaxLength(100).setAutocomplete(true);
const channel = option => option.setName('channel').setDescription('Allowed channel')
    .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement, ChannelType.PublicThread, ChannelType.PrivateThread);
const requiredChannel = option => channel(option).setRequired(true);
const role = option => option.setName('role').setDescription('Allowed or action role').setRequired(true);

data.addSubcommand(sub => sub.setName('add').setDescription('Add a responder')
    .addStringOption(option => option.setName('trigger').setDescription('Trigger keyword or pattern').setRequired(true).setMinLength(1).setMaxLength(100))
    .addStringOption(option => option.setName('response').setDescription('Response. Variables: {user} {username} {server} {channel}').setRequired(true).setMinLength(1).setMaxLength(2000))
    .addStringOption(option => option.setName('match_type').setDescription('How to match the trigger').addChoices(
        { name: 'Contains (default)', value: 'contains' }, { name: 'Exact Match', value: 'exact' },
        { name: 'Wildcard (*)', value: 'wildcard' }, { name: 'Regex (dev only)', value: 'regex' }))
    .addChannelOption(option => channel(option).setDescription('Only respond in this channel'))
    .addRoleOption(option => option.setName('role').setDescription('Only respond to members with this role'))
    .addIntegerOption(option => option.setName('cooldown').setDescription('Cooldown in seconds (default: 60)').setMinValue(5).setMaxValue(3600))
    .addBooleanOption(option => option.setName('reply').setDescription('Reply to the triggering message'))
    .addBooleanOption(option => option.setName('delete').setDescription('Delete the triggering message'))
    .addIntegerOption(option => option.setName('self_destruct').setDescription('Delete response after 6-60 seconds').setMinValue(6).setMaxValue(60))
    .addStringOption(option => option.setName('mentions').setDescription('Allowed mentions').addChoices(
        { name: 'None', value: 'none' }, { name: 'Users', value: 'users' }, { name: 'Roles', value: 'roles' }, { name: 'Everyone', value: 'everyone' })))
    .addSubcommand(sub => sub.setName('update').setDescription('Update a responder').addStringOption(trigger)
        .addStringOption(option => option.setName('response').setDescription('New response').setRequired(true).setMinLength(1).setMaxLength(2000)))
    .addSubcommand(sub => sub.setName('enable').setDescription('Enable a responder').addStringOption(trigger))
    .addSubcommand(sub => sub.setName('disable').setDescription('Disable a responder').addStringOption(trigger))
    .addSubcommand(sub => sub.setName('remove').setDescription('Remove a responder').addStringOption(trigger))
    .addSubcommand(sub => sub.setName('list').setDescription('List responders'))
    .addSubcommand(sub => sub.setName('clear').setDescription('Remove every responder')
        .addBooleanOption(option => option.setName('confirm').setDescription('Confirm removal').setRequired(true)))
    .addSubcommand(sub => sub.setName('reset').setDescription('Reset every responder')
        .addBooleanOption(option => option.setName('confirm').setDescription('Confirm removal').setRequired(true)))
    .addSubcommand(sub => sub.setName('channels-add').setDescription('Allow a channel').addStringOption(trigger).addChannelOption(requiredChannel))
    .addSubcommand(sub => sub.setName('channels-remove').setDescription('Remove a channel restriction').addStringOption(trigger).addChannelOption(requiredChannel))
    .addSubcommand(sub => sub.setName('channels-list').setDescription('List channel restrictions').addStringOption(trigger))
    .addSubcommand(sub => sub.setName('roles-add').setDescription('Allow a role').addStringOption(trigger).addRoleOption(role))
    .addSubcommand(sub => sub.setName('roles-remove').setDescription('Remove a role restriction').addStringOption(trigger).addRoleOption(role))
    .addSubcommand(sub => sub.setName('roles-list').setDescription('List role restrictions').addStringOption(trigger))
    .addSubcommand(sub => sub.setName('role-add').setDescription('Add a role action').addStringOption(trigger).addRoleOption(role)
        .addStringOption(option => option.setName('mode').setDescription('Action').setRequired(true).addChoices(
            { name: 'Add', value: 'add' }, { name: 'Remove', value: 'remove' }, { name: 'Toggle', value: 'toggle' })))
    .addSubcommand(sub => sub.setName('role-remove').setDescription('Remove a role action').addStringOption(trigger).addRoleOption(role))
    .addSubcommand(sub => sub.setName('role-list').setDescription('List role actions').addStringOption(trigger));

// Responders made with the old /autorespond keep their one channel or role in a single-value column.
// Reads include it, and the first edit moves it into the list, because the service requires both to match.
const LISTS = {
    channels: { field: 'channelIds', single: { channelId: null }, legacy: row => row.channelId, format: id => `<#${id}>` },
    roles: { field: 'roleIds', single: { requireRoleId: null }, legacy: row => row.requireRoleId, format: id => `<@&${id}>` },
    role: {
        field: 'actionRoles', single: { actionRoleId: null, actionRoleMode: null },
        legacy: row => row.actionRoleId && { roleId: row.actionRoleId, mode: row.actionRoleMode || 'add' },
        format: item => `${item.mode} <@&${item.roleId}>`
    }
};

function readList(row, { field, legacy }) {
    const values = JSON.parse(row[field] || '[]');
    const single = legacy(row);
    return single && !values.includes(single) ? [single, ...values] : values;
}

function findResponders(guildId, input) {
    const inGuild = eq(autoResponses.guildId, guildId);
    const id = /^#(\d+)$/.exec(input)?.[1];
    const byId = id && db.select().from(autoResponses).where(and(inGuild, eq(autoResponses.id, Number(id)))).get();
    return byId ? [byId] : db.select().from(autoResponses).where(and(inGuild, eq(autoResponses.trigger, input))).all();
}

function summarize(values, format, noun) {
    return values.length > 3 ? `${values.length} ${noun}` : values.map(format).join(' ');
}

function describe(row) {
    const [channels, roles, actions] = [LISTS.channels, LISTS.roles, LISTS.role].map(list => readList(row, list));
    const details = [
        row.matchType,
        `${row.cooldown || 0}s cooldown`,
        channels.length ? summarize(channels, LISTS.channels.format, 'channels') : 'all channels',
        roles.length && `needs ${summarize(roles, LISTS.roles.format, 'roles')}`,
        actions.length && `${actions.length} role action(s)`,
        row.reply && 'replies',
        row.deleteTrigger && 'deletes trigger',
        row.selfDestructSeconds && `self-destructs after ${row.selfDestructSeconds}s`,
        row.mentionPolicy !== 'none' && `pings ${row.mentionPolicy}`,
        `${row.useCount || 0} uses`
    ].filter(Boolean).join(' · ');
    return `#${row.id} ${row.enabled ? '✅' : '⏸️'} **${row.trigger}** → ${row.response.replace(/\s+/g, ' ').slice(0, 100)}\n${details}`;
}

async function addResponder(interaction, client, reply) {
    const { options, guild, user, member } = interaction;
    const triggerText = options.getString('trigger');
    const matchType = options.getString('match_type') || 'contains';
    const mentionPolicy = options.getString('mentions') || 'none';
    if (['everyone', 'roles'].includes(mentionPolicy) && user.id !== guild.ownerId
        && !member?.permissions?.has(PermissionFlagsBits.MentionEveryone)) {
        return reply('You need **Mention @everyone, @here, and All Roles** to make a responder that pings everyone or roles.');
    }
    if (matchType === 'regex') {
        if (!config.developers.includes(user.id)) return reply('Regex matching is restricted to bot developers. Use **wildcard** or **contains** instead.');
        try {
            new RegExp(triggerText);
        } catch (error) {
            return reply(`The regex pattern is invalid: ${error.message}`);
        }
    }
    const channelIds = JSON.stringify([options.getChannel('channel')?.id].filter(Boolean));
    const roleIds = JSON.stringify([options.getRole('role')?.id].filter(Boolean));
    const duplicate = db.select().from(autoResponses)
        .where(and(eq(autoResponses.guildId, guild.id), eq(autoResponses.trigger, triggerText))).all()
        .find(row => JSON.stringify(readList(row, LISTS.channels)) === channelIds && JSON.stringify(readList(row, LISTS.roles)) === roleIds);
    if (duplicate) return reply(`That trigger already has an auto-responder (#${duplicate.id}) for the same channel and role.`);

    let created;
    try {
        created = createAutoResponder({
            guildId: guild.id, trigger: triggerText, response: options.getString('response'), creatorId: user.id,
            matchType, channelIds, roleIds, mentionPolicy,
            cooldown: options.getInteger('cooldown') || 60,
            reply: options.getBoolean('reply') || false, deleteTrigger: options.getBoolean('delete') || false,
            selfDestructSeconds: options.getInteger('self_destruct'),
            enabled: true, useCount: 0, createdAt: new Date()
        });
    } catch (error) {
        if (error.code === 'AUTO_RESPONDER_LIMIT') return reply(error.message);
        throw error;
    }
    client.autoResponderService.invalidateCache(guild.id);
    return reply(`Auto-responder created.\n${describe(created)}`);
}

async function listResponders(interaction, reply) {
    const rows = db.select().from(autoResponses).where(eq(autoResponses.guildId, interaction.guild.id)).orderBy(autoResponses.id).all();
    if (!rows.length) return reply('No auto-responders configured.');
    const pages = paginateArray(rows, LIST_PAGE_SIZE);
    return sendPaginatedMessage({
        interaction, totalPages: pages.length, customIdPrefix: 'autoresponder', deferred: true,
        renderPage: async page => embeds.brand('Auto-Responders', pages[page].map(describe).join('\n\n'))
            .setFooter({ text: `Page ${page + 1}/${pages.length} · ${rows.length}/${MAX_AUTO_RESPONDERS} used` })
    });
}

module.exports = {
    data,
    permissions: [PermissionFlagsBits.ManageGuild],
    cooldown: 2,
    longRunning: true,
    deferEphemeral: true,

    async autocomplete(interaction) {
        const query = interaction.options.getFocused().toLowerCase();
        const rows = db.select().from(autoResponses).where(eq(autoResponses.guildId, interaction.guild.id)).orderBy(autoResponses.trigger).all();
        await interaction.respond(rows
            .filter(row => row.trigger.toLowerCase().includes(query) || `#${row.id}`.startsWith(query))
            .slice(0, 25)
            .map(row => ({ name: `#${row.id} ${row.enabled ? '✅' : '⏸️'} ${row.trigger}`.slice(0, 100), value: `#${row.id}` })));
    },

    async execute(interaction, client) {
        const action = interaction.options.getSubcommand();
        const guildId = interaction.guild.id;
        const reply = content => interaction.editReply({ content, allowedMentions: { parse: [] } });
        if (action === 'add') return addResponder(interaction, client, reply);
        if (action === 'list') return listResponders(interaction, reply);
        if (['clear', 'reset'].includes(action)) {
            if (!interaction.options.getBoolean('confirm')) return reply('Nothing was removed. Set `confirm` to true to continue.');
            const removed = await db.delete(autoResponses).where(eq(autoResponses.guildId, guildId)).returning().all();
            client.autoResponderService.invalidateCache(guildId);
            return reply(`Removed ${removed.length} auto-responder(s).`);
        }

        const matches = findResponders(guildId, interaction.options.getString('trigger'));
        if (!matches.length) return reply('That auto-responder does not exist.');
        if (matches.length > 1) {
            return reply(`${matches.length} auto-responders use that trigger. Pick one from the suggestions, or type its ID: ${matches.slice(0, 25).map(match => `#${match.id}`).join(', ')}`);
        }
        const [row] = matches;
        const listName = action.endsWith('-list') || action.endsWith('-add') || action.endsWith('-remove') ? action.split('-')[0] : null;
        const list = LISTS[listName];
        if (action.endsWith('-list')) {
            const values = readList(row, list);
            const shown = values.slice(0, 50).map(list.format).join('\n');
            return reply(values.length ? `${shown}${values.length > 50 ? `\n… ${values.length - 50} more.` : ''}` : 'None configured.');
        }
        if (!['remove', 'disable', 'role-remove'].includes(action)) {
            const invalid = await validateResponderRoleAuthority(interaction, row,
                action === 'role-add' ? [interaction.options.getRole('role')?.id] : []);
            if (invalid) return reply(invalid);
        }

        const byId = eq(autoResponses.id, row.id);
        if (action === 'remove') await db.delete(autoResponses).where(byId);
        else if (action === 'enable' || action === 'disable') await db.update(autoResponses).set({ enabled: action === 'enable' }).where(byId);
        else if (action === 'update') await db.update(autoResponses).set({ response: interaction.options.getString('response') }).where(byId);
        else {
            const target = listName === 'channels' ? interaction.options.getChannel('channel') : interaction.options.getRole('role');
            if (action === 'role-add' && (!target.editable || target.managed)) {
                return reply('That role is managed or above ByteBot and cannot be used safely.');
            }
            const next = readList(row, list).filter(item => (item.roleId || item) !== target.id);
            if (action.endsWith('-add')) next.push(listName === 'role' ? { roleId: target.id, mode: interaction.options.getString('mode') } : target.id);
            await db.update(autoResponses).set({ ...list.single, [list.field]: JSON.stringify(next) }).where(byId);
        }
        client.autoResponderService.invalidateCache(guildId);
        const verb = { remove: 'removed', enable: 'enabled', disable: 'disabled' }[action] || 'updated';
        return reply(`Auto-responder #${row.id} (**${row.trigger}**) ${verb}.`);
    }
};
