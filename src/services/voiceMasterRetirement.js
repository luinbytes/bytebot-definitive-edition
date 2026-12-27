const { sqlite } = require('../database');
const logger = require('../utils/logger');

// VoiceMaster is gone, but servers may still have its temporary channels open and its join role handed out.
// This closes both out as people leave. Its rows are only marked finished, never deleted.
const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MEMBER = 10007;
const UNKNOWN_ROLE = 10011;

async function closeRoomIfEmpty(guild, channelId) {
    try {
        const channel = guild.channels.cache.get(channelId) || await guild.channels.fetch(channelId);
        // Bots (the music bot) never keep a room open.
        if ([...channel.members.values()].some(member => !member.user.bot)) return;
        await channel.delete('VoiceMaster was retired and this channel is empty');
    } catch (error) {
        if (error.code !== UNKNOWN_CHANNEL) throw error;
    }
    sqlite.transaction(() => {
        sqlite.prepare("UPDATE bytepods SET state = 'lost', cleanup_after = NULL WHERE channel_id = ? AND source_channel_id IS NOT NULL")
            .run(channelId);
        sqlite.prepare("UPDATE voice_master_creations SET state = 'failed', error = 'VoiceMaster was retired.' WHERE channel_id = ?")
            .run(channelId);
    })();
}

async function takeBackJoinRole(guild, grant) {
    try {
        const member = guild.members.cache.get(grant.member_id) || await guild.members.fetch(grant.member_id);
        await member.roles.remove(grant.role_id, 'VoiceMaster channel left');
    } catch (error) {
        if (![UNKNOWN_MEMBER, UNKNOWN_ROLE].includes(error.code)) throw error;
    }
    sqlite.prepare(`UPDATE voice_master_join_roles SET added_by_bot = 0
        WHERE guild_id = ? AND channel_id = ? AND member_id = ?`).run(grant.guild_id, grant.channel_id, grant.member_id);
}

async function attempt(channelId, action) {
    try {
        await action();
    } catch (error) {
        logger.warn(`VoiceMaster retirement will retry channel ${channelId}: ${error.message}`);
    }
}

async function handleVoiceLeave(oldState, newState) {
    const { guild, member, channelId: newChannelId } = newState;
    const { channelId } = oldState;
    if (!channelId || channelId === newChannelId) return;
    const room = sqlite.prepare(`SELECT 1 FROM bytepods WHERE channel_id = ?
        AND source_channel_id IS NOT NULL AND bot_owned = 1 AND state <> 'lost'`).get(channelId);
    if (!room) return;
    const grant = sqlite.prepare(`SELECT * FROM voice_master_join_roles
        WHERE guild_id = ? AND channel_id = ? AND member_id = ? AND added_by_bot = 1`).get(guild.id, channelId, member.id);
    if (grant) await attempt(channelId, () => takeBackJoinRole(guild, grant));
    await attempt(channelId, () => closeRoomIfEmpty(guild, channelId));
}

// Catches whatever was left behind while the bot was offline, or by a failed attempt.
async function sweep(client) {
    const reachable = guildId => {
        const guild = client.guilds.cache.get(guildId);
        // During an outage every channel looks empty.
        return guild?.available === false ? null : guild;
    };
    const grants = sqlite.prepare('SELECT * FROM voice_master_join_roles WHERE added_by_bot = 1').all();
    for (const grant of grants) {
        const guild = reachable(grant.guild_id);
        if (!guild || guild.channels.cache.get(grant.channel_id)?.members.has(grant.member_id)) continue;
        await attempt(grant.channel_id, () => takeBackJoinRole(guild, grant));
    }
    // A creation cut off by the last shutdown has a channel but no bytepods row.
    const rooms = sqlite.prepare(`SELECT guild_id, channel_id FROM bytepods
            WHERE source_channel_id IS NOT NULL AND bot_owned = 1 AND state <> 'lost'
        UNION SELECT guild_id, channel_id FROM voice_master_creations
            WHERE channel_id IS NOT NULL AND state IN ('pending', 'deleting')`).all();
    for (const room of rooms) {
        const guild = reachable(room.guild_id);
        if (guild) await attempt(room.channel_id, () => closeRoomIfEmpty(guild, room.channel_id));
    }
}

module.exports = { handleVoiceLeave, sweep };
