const { Message, PermissionsBitField, Client, GuildMember } = require("discord.js");
const { extractUrlsFromContent, containsKeyIndicators, MINIMUM_INDICATORS, suspiciousDmRequests, discordInvitePattern } = require("../DAL/bodyparserApi");
const { recordError, hashMessage } = require("../DAL/databaseApi");
const { spamUrlDetected } = require("../DAL/maliciousUrlTracking");
const { getServerIdFromInvite, extractHostname } = require("../DAL/urlTesterApi");

const reason = "Link spam";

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
                        await recordError(guildId, userId, "Line 55 of antiLinkSpam.js: " + JSON.stringify(delErr), reason);
                    } catch { console.log(`Line 56 of antiLinkSpam.js: Unable to delete message in ${guildId} for user ${userId}`); }
                });
            }
        } catch (err) {
            try {
                await recordError(guildId, userId, err.toString(), reason);
            } catch (err2) {
                await recordError("", "", err2.toString(), reason);
            }
        }
    }
}

/**
 * @description Looks for nitro/steam scams and removes them
 * @param {Message} message The message object
 * @param {Boolean|null} ignoreSusText Ignore suspicious text as part of the rules
 * @param {GuildMember} memberFromMessage The member who made the message
 * @returns {Promise<Boolean>} Whether or not the message was acted on in some way
 */
async function monitor(message, ignoreSusText, memberFromMessage) {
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
        const urlsFound = extractUrlsFromContent(message.content, true);
        let isTextSus = false;

        if (!ignoreSusText) {
            isTextSus = suspiciousDmRequests(message.content);
        }

        // if the message contains a URL, log it.  If the same message is being spammed, remove it
        // if the user keeps spamming, remove the user, and back-delete all prior messages

        if (urlsFound.length > 0 || isTextSus) {
            if (!isTextSus) {
                // check if the link is an invite code.  If it is, get the server ID
                let isThisServer = true;
                // ignore tenor.com since that's Discord's native GIF integration
                let allApprovedDomains = true;
                for (let url of urlsFound) {
                    if (isThisServer) {
                        let linkServer = await getServerIdFromInvite(url);

                        if (linkServer) {
                            if (linkServer === guildId) {
                                continue;
                            }
                        }
        
                        isThisServer = false;
                    }

                    if (extractHostname(url) !== "tenor.com") allApprovedDomains = false;
                }

                if (isThisServer) return false;
                if (allApprovedDomains) return false;
            }

            // get a key for the user + message + guild
            const userGuildHash = hashMessage(userId, guildId, "");
            const cleanMessage = message.content ? message.content.replace(discordInvitePattern, '[DISCORDINVITE]') : '';
            const hash = hashMessage(userId, guildId, cleanMessage);

            if (!messageLogs[userGuildHash] || messageLogs[userGuildHash].hash !== hash) {
                // this is a unique message, hash it and exit
                messageLogs[userGuildHash] = {
                    hash,
                    first: now,
                    last: now,
                    hasKeyIndicators: containsKeyIndicators(message.content, true) > MINIMUM_INDICATORS,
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
            log.last = now;

            if (log.hasKeyIndicators) {
                // be more strict - treat this as a scam
                if (log.messages.length === 2) {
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
                // be more lax - it could just be spam
                if (log.messages.length === 2) {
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
            await recordError(guildId, userId, err.toString(), reason);
        } catch (err2) {
            await recordError("", "", err2.toString(), reason);
        }

        return false;
    }
 }

module.exports = monitor;