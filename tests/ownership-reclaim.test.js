/**
 * BytePod Ownership Reclaim Logic Tests
 * Tests for the ownership transfer and reclaim system edge cases
 */

const fs = require('fs');
const path = require('path');

// Test utilities
function readFile(relativePath) {
    return fs.readFileSync(path.join(__dirname, '..', relativePath), 'utf8');
}

describe('Ownership Reclaim - VoiceStateUpdate Logic', () => {
    const voiceStateContent = readFile('src/events/voiceStateUpdate.js');

    test('should atomically set reclaimRequestPending to true before sending prompt', () => {
        expect(voiceStateContent).toContain('reclaimRequestPending: true');

        const updateRegex = /db\.update\(bytepods\)\.set\(\{\s*reclaimRequestPending:\s*true\s*\}\)\s*\.where\(and\(eligible,[\s\S]*?eq\(bytepods\.reclaimRequestPending, false\)[\s\S]*?\.run\(\)/;
        expect(voiceStateContent).toMatch(updateRegex);
        expect(voiceStateContent).toMatch(/if \(claimed\.changes\) \{\s*reclaimReservationsSinceBoot\.add\(joinedChannelId\);\s*try \{\s*await channel\.send\(/);
    });

    test('should backfill originalOwnerId for old pods', () => {
        expect(voiceStateContent).toContain('!podData.originalOwnerId');
        expect(voiceStateContent).toContain('Backfilled originalOwnerId');

        // Should check if originalOwnerId is null and current user is owner
        expect(voiceStateContent).toContain('podData.ownerId === member.id');
    });
});

describe('Ownership Reclaim - Button Interaction Logic', () => {
    const bytepodContent = readFile('src/commands/utility/bytepod.js');

    test('should use reply instead of deferUpdate to avoid voice reconnect', () => {
        // Should NOT use deferUpdate for reclaim request
        const reclaimRequestSection = bytepodContent.match(
            /bytepod_reclaim_request_([\s\S]*?)return;/
        );

        expect(reclaimRequestSection).toBeTruthy();
        expect(reclaimRequestSection[0]).toContain('await interaction.reply');
        expect(reclaimRequestSection[0]).toContain('MessageFlags.Ephemeral');

        // Should NOT contain the actual deferUpdate() call (comments are ok)
        expect(reclaimRequestSection[0]).not.toContain('await interaction.deferUpdate()');
    });

    test('should send ephemeral confirmation when request is sent', () => {
        expect(bytepodContent).toContain('Request sent to the current owner!');
        expect(bytepodContent).toContain('MessageFlags.Ephemeral');
    });

    test('should disable button after clicking (not delete message)', () => {
        const reclaimRequestSection = bytepodContent.match(
            /bytepod_reclaim_request_([\s\S]*?)return;/
        );

        // Should edit the message to remove components
        expect(reclaimRequestSection[0]).toContain('interaction.message.edit');
        expect(reclaimRequestSection[0]).toContain('components: []');

        // Should NOT delete the message in this section
        expect(reclaimRequestSection[0]).not.toContain('message.delete');
    });

    test('should clear reclaimRequestPending when ownership is accepted', () => {
        expect(bytepodContent).toContain('bytepod_reclaim_accept');
        expect(bytepodContent).toContain('reclaimRequestPending: false');

        // Should be part of the accept handler
        const hasAcceptHandler = bytepodContent.includes('bytepod_reclaim_accept') &&
                                  bytepodContent.includes('ownerId: requesterId') &&
                                  bytepodContent.includes('reclaimRequestPending: false');
        expect(hasAcceptHandler).toBe(true);
    });

    test('should clear reclaimRequestPending when ownership is denied', () => {
        expect(bytepodContent).toContain('bytepod_reclaim_deny');
        expect(bytepodContent).toContain('reclaimRequestPending: false');

        // Should update the database to clear the flag
        const hasDenyHandler = bytepodContent.includes('bytepod_reclaim_deny') &&
                                bytepodContent.includes('db.update(bytepods)') &&
                                bytepodContent.includes('reclaimRequestPending: false');
        expect(hasDenyHandler).toBe(true);
    });
});

describe('Ownership Reclaim - Edge Case Prevention', () => {
    const voiceStateContent = readFile('src/events/voiceStateUpdate.js');

    test('should prevent duplicate prompts with multiple checks', () => {
        // Check 1: originalOwnerId must match
        expect(voiceStateContent).toContain('podData.originalOwnerId === member.id');

        // Check 2: ownerId must NOT match (ownership was transferred)
        expect(voiceStateContent).toContain('podData.ownerId !== member.id');

        // Check 3: Not in grace period
        expect(voiceStateContent).toContain('!podData.ownerLeftAt');

        // Check 4: No pending request (THE FIX)
        expect(voiceStateContent).toContain('!podData.reclaimRequestPending');
    });
});

describe('Ownership Reclaim - Error Handling', () => {
    const bytepodContent = readFile('src/commands/utility/bytepod.js');

    test('should handle errors when sending Accept/Deny message', () => {
        const reclaimRequestSection = bytepodContent.match(
            /bytepod_reclaim_request_([\s\S]*?)return;/
        );

        expect(reclaimRequestSection[0]).toContain('try {');
        expect(reclaimRequestSection[0]).toContain('} catch (e)');
        expect(reclaimRequestSection[0]).toContain('logger.error');
    });

    test('should handle errors during ownership transfer', () => {
        // Check that accept handler has try/catch and error handling
        expect(bytepodContent).toContain('bytepod_reclaim_accept');

        const hasErrorHandling = bytepodContent.includes('Failed to transfer ownership') &&
                                  bytepodContent.includes('logger.error');
        expect(hasErrorHandling).toBe(true);
    });
});

