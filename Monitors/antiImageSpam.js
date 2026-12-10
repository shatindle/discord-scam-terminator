const { Message, PermissionsBitField, Client, GuildMember } = require("discord.js");
const { recordError, hashMessage } = require("../DAL/databaseApi");
const { spamUrlDetected } = require("../DAL/maliciousUrlTracking");
const { LESS_THAN_THIS_IS_SPAM } = require("../DAL/spamNumbers");

const reason = "Image spam";

const messageLogs = {};
const time = 1000 * 40;

function expire() {
    const expired = [];
    const expirationTime = new Date().valueOf() - time;

    for (const [key, value] of Object.entries(messageLogs)) {
        if (value.last < expirationTime) {
            expired.push(key);
        }
    }

    expired.forEach(k => delete messageLogs[k]);
}

let expireTimer = setInterval(expire, time);

/**
 * 
 * @param {Client} client 
 * @param {Array<{messageId:string,channelId:string,deleted:boolean}>} messageList 
 * @param {String} guildId 
 * @param {String} userId 
 */
async function cleanup(client, messageList, guildId, userId) {
    // shallow copy this array since it's possible other messages will be added
    messageList = [...messageList];

    for (let i = 0; i < messageList.length; i++) {
        try {
            const ids = messageList[i];

            // make sure something else didn't beat us to deleting this
            if (ids.deleted) continue;

            const channel = await client.channels.fetch(ids.channelId);
            const message = await channel.messages.fetch(ids.messageId);

            if (message.deletable) {
                // final check to avoid a race condition
                if (ids.deleted) continue;

                ids.deleted = true;
                message.delete().catch(async (delErr) => {
                    try {
                        await recordError(guildId, userId, "Line 54 of antiImageSpam.js: " + JSON.stringify(delErr), reason);
                    } catch { console.log(`Line 55 of antiImageSpam.js: Unable to delete message in ${guildId} for user ${userId}`); }
                });
            }
        } catch (err) {
            try {
                await recordError(guildId, userId, "Line 56 of antiImageSpam.js: " + JSON.stringify(err), reason);
            } catch (err2) {
                await recordError("", "", err2.toString(), reason);
            }
        }
    }
}

/**
 * @description Looks for nitro/steam scams and removes them
 * @param {Message} message The message object
 * @param {GuildMember} memberFromMessage The member who made the message
 * @returns {Promise<Boolean>} Whether or not the message was acted on in some way
 */
async function monitor(message, memberFromMessage) {
    // ignore posts from bots
    if (message.author.bot) return false;

    try {
        // ignore posts from mods
        if (memberFromMessage.permissions.has(PermissionsBitField.Flags.ManageMessages)) return false;
    } catch (err) {
        await recordError(
            message?.guild?.id ?? "", 
            message?.member?.id ?? "", 
            "permissions property null: " + err.toString(), 
            reason);
        // for now, exit since we couldn't keep going
        return false;
    }

    const client = message.client;
    const guildId = message.guild.id;
    const userId = memberFromMessage.id;
    const channelId = message.channel.id;
    const now = new Date().valueOf();

    try {
        const username = memberFromMessage.user.username + "#" + memberFromMessage.user.discriminator;
        const hasImages = message.attachments && message.attachments.size > 0;

        const has4Images = hasImages && message.attachments.size >= 4;

        // if the message contains a URL, log it.  If the same message is being spammed, remove it
        // if the user keeps spamming, remove the user, and back-delete all prior messages

        if (hasImages) {
            // get a key for the user + message + guild
            const userGuildHash = hashMessage(userId, guildId, "");

            // vary the hash if the image count changes
            const hash = hashMessage(userId, guildId, message.attachments.size.toString());

            if (!messageLogs[userGuildHash] || messageLogs[userGuildHash].hash !== hash) {
                // this is a unique message, hash it and exit
                messageLogs[userGuildHash] = {
                    hash,
                    first: now,
                    last: now,
                    messages: [{
                        messageId: message.id,
                        channelId,
                        deleted: false
                    }]
                };

                return false;
            }

            const log = messageLogs[userGuildHash];

            // ignore this message if we've already seen it in this channel
            if (log.messages.some(t => t.channelId === channelId))
                return false;

            log.messages.push({
                messageId: message.id,
                channelId,
                deleted: false
            });

            // only be aggressive if this image count is 4 as that's the crypto scam
            const tooSoon = now - log.last < LESS_THAN_THIS_IS_SPAM && has4Images;

            log.last = now;

            if (tooSoon) {
                // delete all and remove
                log.messages[log.messages.length - 1].deleted = true;
                const priorMessages = log.messages.filter(m => !m.deleted);
                if (await spamUrlDetected(message, guildId, userId, username, reason, "remove", memberFromMessage)) {
                    await cleanup(client, priorMessages, guildId, userId);
                }
                return true;
            } else if (log.messages.length === 2) {
                // be more lax - it could be spam, but we're not completely sure yet
                // do nothing
                return false;
            } else if (log.messages.length === 3) {
                // delete all and warn
                log.messages[log.messages.length - 1].deleted = true;
                const priorMessages = log.messages.filter(m => !m.deleted);
                if (await spamUrlDetected(message, guildId, userId, username, reason, "warn", memberFromMessage)) {
                    await cleanup(client, priorMessages, guildId, userId);
                }
                return true;
            } else {
                // delete all and remove
                log.messages[log.messages.length - 1].deleted = true;
                const priorMessages = log.messages.filter(m => !m.deleted);
                if (await spamUrlDetected(message, guildId, userId, username, reason, "remove", memberFromMessage)) {
                    await cleanup(client, priorMessages, guildId, userId);
                }
                return true;
            }
        } else {
            // bots are now sometimes editing messages that are not dangerous to something that is
            // do not assume users posting benign messages are safe anymore, continue to monitor

            // // the user sent a message that is not suspicious.  They are likely not a botted user
            // // if the user is hashed, clear it
            // const userGuildHash = hashMessage(userId, guildId, "");
            // if (messageLogs[userGuildHash]) {
            //     delete messageLogs[userGuildHash];
            // }
        }

        return false;
    } catch (err) {
        // something went wrong when assessing the message content
        try {
            await recordError(guildId, userId, "Line 174 of antiImageSpam.js: " + JSON.stringify(err), reason);
        } catch (err2) {
            await recordError("", "", err2.toString(), reason);
        }

        return false;
    }
 }

module.exports = monitor;