const { AttachmentBuilder, SlashCommandBuilder } = require('discord.js');
const embeds = require('../../utils/embeds');
const { evaluateExpression } = require('../../services/informationLookupService');
const { UserFacingError } = require('../../utils/errorHandlerUtil');
const addSubcommands = require('../../utils/common/addSubcommands');

const textOption = (name, description, maxLength) => sub => sub
    .addStringOption(option => option.setName(name).setDescription(description).setRequired(true).setMaxLength(maxLength));

const data = addSubcommands(
    new SlashCommandBuilder().setName('lookup').setDescription('Calculate, translate, and look up public information').setDMPermission(true),
    [
        ['calculate', 'Evaluate a mathematical expression', textOption('expression', 'Arithmetic expression', 500)],
        ['qr', 'Generate a QR code for a website URL', textOption('url', 'HTTP or HTTPS website URL', 2048)],
        ['screenshot', 'Capture a screenshot of a public HTTPS website', textOption('url', 'Public HTTPS website URL', 2048)],
        ['weather', 'Check current weather for a location', textOption('location', 'City or place', 100)],
        ['definition', 'Look up an Urban Dictionary definition', textOption('word', 'Word or phrase', 100)],
        ['translate', 'Translate text to another language',
            textOption('language', 'Language code or full name', 50), textOption('text', 'Text to translate', 2000)]
    ]
).addSubcommandGroup(group => addSubcommands(group.setName('github').setDescription('View information about a GitHub user.'), [
    ['user', 'View information about a GitHub user.', textOption('username', 'GitHub username', 39)],
    ['repository', 'Search public GitHub repositories', textOption('query', 'Repository name', 100)],
    ['email', 'Find public commits authored by an email', textOption('email', 'Commit author email', 254)]
]));

module.exports = {
    data,
    longRunning: true,
    sourceCategories: ['Information', 'Utility'],

    async execute(interaction, client) {
        const action = interaction.options.getSubcommand();
        const group = interaction.options.getSubcommandGroup(false);
        const service = client.informationLookupService;
        if (!service) throw new UserFacingError('Lookup service is temporarily unavailable.');

        if (group === 'github') {
            if (action === 'user') {
                const user = await service.githubUser(interaction.options.getString('username', true));
                const embed = embeds.brand(user.name || user.username)
                    .setURL(user.url)
                    .setThumbnail(user.avatar)
                    .addFields(
                        { name: 'Bio', value: (user.bio || 'No public bio.').slice(0, 1024) },
                        { name: 'Stats', value: [
                            `Followers: ${user.followers}`,
                            `Following: ${user.following}`,
                            `Public Repos: ${user.repositories}`,
                            `Public Gists: ${user.gists}`
                        ].join('\n') },
                        { name: 'Account Created', value: `<t:${Math.floor(Date.parse(user.createdAt) / 1000)}:D>`, inline: true },
                        { name: 'Website', value: (user.website || 'Not provided.').slice(0, 1024), inline: true },
                        { name: `Contributions (${new Date().getUTCFullYear()})`, value: 'Not available through GitHub’s keyless REST API.' }
                    );
                return interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
            }
            if (action === 'repository') {
                const query = interaction.options.getString('query', true);
                const rows = await service.githubRepositories(query);
                const description = rows.map(row => {
                    const details = [`⭐ ${row.stars}`, `⑂ ${row.forks}`, row.language, row.archived && 'Archived'].filter(Boolean).join(' · ');
                    return `**[${row.name}](${row.url})**\n${(row.description || 'No description.').slice(0, 300)}\n${details}`;
                }).join('\n\n').slice(0, 4000);
                return interaction.editReply({
                    embeds: [embeds.brand(`GitHub repositories: ${query}`, description)],
                    allowedMentions: { parse: [] }
                });
            }
            const email = interaction.options.getString('email', true);
            const rows = await service.githubEmail(email);
            const header = `Author email: ${email}\n\n`;
            const description = rows.map(row => {
                const message = row.message.split('\n')[0].slice(0, 200);
                return `**[${row.repository}](${row.repositoryUrl})** · [${row.sha.slice(0, 7)}](${row.url})\n${message}`;
            }).join('\n\n').slice(0, 4000 - header.length);
            return interaction.editReply({
                embeds: [embeds.brand('Public GitHub commits', `${header}${description}`)],
                allowedMentions: { parse: [] }
            });
        }

        if (action === 'calculate') {
            const expression = interaction.options.getString('expression', true);
            return interaction.editReply({
                embeds: [embeds.brand('Calculation', `**${expression}** = **${evaluateExpression(expression)}**`)],
                allowedMentions: { parse: [] }
            });
        }
        if (action === 'qr' || action === 'screenshot') {
            const image = await service[action](interaction.options.getString('url', true));
            const name = `${action}.png`;
            return interaction.editReply({
                embeds: [embeds.brand(action === 'qr' ? 'QR Code' : 'Website Screenshot').setImage(`attachment://${name}`)],
                files: [new AttachmentBuilder(image, { name })],
                allowedMentions: { parse: [] }
            });
        }
        if (action === 'weather') {
            const weather = await service.weather(interaction.options.getString('location', true));
            return interaction.editReply({ embeds: [embeds.brand(`Weather: ${weather.location}`)
                .addFields(
                    { name: 'Temperature', value: `${weather.temperature} °C`, inline: true },
                    { name: 'Wind', value: `${weather.wind} km/h`, inline: true },
                    { name: 'Humidity', value: `${weather.humidity}%`, inline: true },
                    { name: 'Sun Rise', value: weather.sunrise, inline: true },
                    { name: 'Sun Set', value: weather.sunset, inline: true },
                    { name: 'Visibility', value: `${weather.visibility} m`, inline: true }
                )] });
        }
        if (action === 'definition') {
            const word = interaction.options.getString('word', true);
            const definitions = await service.define(word);
            const embed = embeds.brand(`Definitions: ${word}`);
            let remaining = 5500;
            definitions.forEach((entry, index) => {
                if (remaining <= 0) return;
                const votes = `👍 ${entry.up} · 👎 ${entry.down}`;
                const body = `${entry.definition}${entry.example ? `\n\n*${entry.example}*` : ''}\n${votes}`.slice(0, Math.min(1024, remaining));
                remaining -= body.length;
                embed.addFields({ name: `Definition ${index + 1}`, value: body });
            });
            return interaction.editReply({ embeds: [embed], allowedMentions: { parse: [] } });
        }

        const original = interaction.options.getString('text', true);
        const translated = await service.translate(interaction.options.getString('language', true), original);
        const body = `**Original:** ${original}\n\n**Translation:** ${translated}`;
        if (body.length <= 4000) {
            return interaction.editReply({ embeds: [embeds.brand('Translation', body)], allowedMentions: { parse: [] } });
        }
        return interaction.editReply({
            embeds: [embeds.brand('Translation', 'The complete translation is attached.')],
            files: [new AttachmentBuilder(Buffer.from(`Original:\n${original}\n\nTranslation:\n${translated}`), { name: 'translation.txt' })],
            allowedMentions: { parse: [] }
        });
    }
};
