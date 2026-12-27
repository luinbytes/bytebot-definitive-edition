// A /mod interaction whose options read from `values`.
module.exports = function modInteraction({ guild, member, group = 'user', subcommand, values = {}, channel = guild.channels?.cache.get('channel1') }) {
    return {
        id: 'interaction1', commandName: 'mod', guild, channel, channelId: channel?.id || 'channel1',
        member, user: member.user, deferred: false, replied: false,
        options: {
            getSubcommandGroup: jest.fn().mockReturnValue(group),
            getSubcommand: jest.fn().mockReturnValue(subcommand),
            getString: jest.fn(name => values[name] ?? null),
            getInteger: jest.fn(name => values[name] ?? null),
            getBoolean: jest.fn(name => values[name] ?? null),
            getMember: jest.fn(name => values[name] ?? null),
            getUser: jest.fn(name => values[name]?.user || values[name] || null),
            getRole: jest.fn(name => values[name] ?? null),
            getChannel: jest.fn(name => values[name] ?? null),
            getAttachment: jest.fn(name => values[name] ?? null)
        },
        deferReply: jest.fn(function defer() { this.deferred = true; }),
        editReply: jest.fn(), reply: jest.fn()
    };
};
