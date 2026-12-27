// Every /mod subcommand needs an explicit permission rule; a new one without a rule is refused.
process.env.DATABASE_URL = ':memory:';
const { PermissionFlagsBits } = require('discord.js');
const mod = require('../src/commands/moderation/mod');

const subcommands = mod.data.toJSON().options
    .flatMap(group => (group.options || []).map(subcommand => [group.name, subcommand.name]));

test.each(subcommands)('/mod %s %s has a permission rule', (group, subcommand) => {
    expect(mod.requiredPermissionFor(group, subcommand)).not.toBeUndefined();
});

test('unknown subcommands get no rule instead of Moderate Members', () => {
    expect(mod.requiredPermissionFor('user', 'brand-new-action')).toBeUndefined();
    expect(mod.requiredPermissionFor('newgroup', 'anything')).toBeUndefined();
    expect(mod.requiredPermissionFor('config', 'setup')).toBe(PermissionFlagsBits.Administrator);
    expect(mod.requiredPermissionFor('case', 'undo')).toBeNull();
});
