const { ActionRowBuilder, ButtonBuilder, ButtonStyle, ComponentType } = require('discord.js');

/**
 * Asks the user to confirm with a button, then runs onConfirm with that button's interaction.
 * The command must already have deferred its reply.
 */
async function confirmThen(interaction, { prefix, embed, confirmLabel, cancelled, timedOut, time = 30000, onConfirm }) {
    const reply = await interaction.editReply({
        embeds: [embed],
        components: [new ActionRowBuilder().addComponents(
            new ButtonBuilder().setCustomId(`${prefix}_confirm`).setLabel(confirmLabel).setStyle(ButtonStyle.Danger),
            new ButtonBuilder().setCustomId(`${prefix}_cancel`).setLabel('Cancel').setStyle(ButtonStyle.Secondary)
        )]
    });

    let button;
    try {
        button = await reply.awaitMessageComponent({
            componentType: ComponentType.Button,
            time,
            filter: i => i.user.id === interaction.user.id && i.customId.startsWith(`${prefix}_`)
        });
    } catch {
        return interaction.editReply({ embeds: [timedOut], components: [] });
    }
    if (button.customId === `${prefix}_cancel`) return button.update({ embeds: [cancelled], components: [] });
    return onConfirm(button);
}

module.exports = { confirmThen };
