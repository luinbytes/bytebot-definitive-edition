module.exports = function addSubcommands(builder, definitions) {
    for (const [name, description, ...configure] of definitions) {
        builder.addSubcommand(sub => {
            sub.setName(name).setDescription(description);
            for (const addOptions of configure) addOptions(sub);
            return sub;
        });
    }
    return builder;
};
