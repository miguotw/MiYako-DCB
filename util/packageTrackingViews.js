'use strict';

const {
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    ModalBuilder,
    StringSelectMenuBuilder,
    StringSelectMenuOptionBuilder,
    TextInputBuilder,
    TextInputStyle
} = require('discord.js');

const MAX_SELECT_OPTIONS = 25;
const MAX_NOTE_LENGTH = 100;
const MAX_CARRIER_SELECT_OPTIONS = MAX_SELECT_OPTIONS * 2;

function createPackageTrackingViews(emoji, { findCarrier, createPackagePayload, createAddPackageButton, withAddPackageRow }) {
    function createPanelRows() {
        return [
            new ActionRowBuilder().addComponents(
                createAddPackageButton(),
                new ButtonBuilder()
                    .setCustomId('package_panel_active')
                    .setLabel('追蹤中包裹')
                    .setStyle(ButtonStyle.Secondary),
                new ButtonBuilder()
                    .setCustomId('package_panel_archived')
                    .setLabel('已封存包裹')
                    .setStyle(ButtonStyle.Secondary),
                new ButtonBuilder()
                    .setCustomId('package_panel_delete_archived')
                    .setLabel('刪除包裹')
                    .setStyle(ButtonStyle.Danger)
            )
        ];
    }

    function createPackageAddModal(detached = false) {
        return new ModalBuilder()
            .setCustomId(detached ? 'package_panel_add_modal:detached' : 'package_panel_add_modal')
            .setTitle('新增物流追蹤')
            .addComponents(
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('trackingNumber')
                        .setLabel('物流追蹤單號')
                        .setStyle(TextInputStyle.Short)
                        .setRequired(true)
                ),
                new ActionRowBuilder().addComponents(
                    new TextInputBuilder()
                        .setCustomId('note')
                        .setLabel('備註')
                        .setStyle(TextInputStyle.Short)
                        .setMaxLength(MAX_NOTE_LENGTH)
                        .setRequired(false)
                )
            );
    }

    function createNoteModal(record) {
        const needsReplacement = record.note?.length > MAX_NOTE_LENGTH;
        const noteInput = new TextInputBuilder()
            .setCustomId('note')
            .setLabel(needsReplacement ? `原備註超過 ${MAX_NOTE_LENGTH} 字，請輸入新備註或取消保留原文` : '備註')
            .setStyle(TextInputStyle.Short)
            .setMaxLength(MAX_NOTE_LENGTH)
            .setRequired(needsReplacement);

        if (record.note && !needsReplacement) {
            noteInput.setValue(record.note);
        }

        return new ModalBuilder()
            .setCustomId(`package_panel_note_modal:${record.userPackageID}`)
            .setTitle('修改包裹備註')
            .addComponents(
                new ActionRowBuilder().addComponents(
                    noteInput
                )
            );
    }

    function createCarrierChoiceView(carrierIDs) {
        const shownCount = Math.min(carrierIDs.length, MAX_CARRIER_SELECT_OPTIONS);
        const description = [
            '偵測到多個可能的物流商，請從下方選單選擇。',
            carrierIDs.length > MAX_CARRIER_SELECT_OPTIONS
                ? `\n僅顯示前 ${shownCount} 個候選項目，若沒有正確物流商，請重新檢查單號後再試。`
                : carrierIDs.length > MAX_SELECT_OPTIONS
                    ? '\n候選項目較多，已分成兩個選單顯示。'
                    : ''
        ].join('');

        return { title: `${emoji} ┃ 物流追蹤 - 選擇物流商`, description };
    }

    function createCarrierChoiceRows(carrierIDs, carriers, sessionID) {
        const shownCarrierIDs = carrierIDs.slice(0, MAX_CARRIER_SELECT_OPTIONS);
        const chunks = [
            shownCarrierIDs.slice(0, MAX_SELECT_OPTIONS),
            shownCarrierIDs.slice(MAX_SELECT_OPTIONS, MAX_CARRIER_SELECT_OPTIONS)
        ].filter(chunk => chunk.length);

        return chunks.map((chunk, chunkIndex) => {
            const offset = chunkIndex * MAX_SELECT_OPTIONS;
            const menu = new StringSelectMenuBuilder()
                .setCustomId(`${chunkIndex === 0 ? 'package_panel_select_carrier' : 'package_panel_select_carrier_2'}:${sessionID}`)
                .setPlaceholder(chunkIndex === 0 ? '選擇物流商' : '選擇物流商（26-50）')
                .addOptions(
                    chunk.map((carrierID, index) => {
                        const carrierIndex = offset + index;
                        const carrier = findCarrier(carriers, carrierID);
                        const name = carrier?.name || `物流商 ${carrierIndex + 1}`;
                        return new StringSelectMenuOptionBuilder()
                            .setLabel(name.slice(0, 100))
                            .setDescription('選擇此物流商')
                            .setValue(String(carrierIndex));
                    })
                );

            return new ActionRowBuilder().addComponents(menu);
        });
    }

    function createPackageSelectRow(records, customId, placeholder) {
        const menu = new StringSelectMenuBuilder()
            .setCustomId(customId)
            .setPlaceholder(placeholder)
            .setMinValues(1)
            .setMaxValues(1)
            .addOptions(
                records.slice(0, MAX_SELECT_OPTIONS).map(record =>
                    new StringSelectMenuOptionBuilder()
                        .setLabel((record.note || '無備註').slice(0, 100))
                        .setDescription((record.carrierName || '未知物流').slice(0, 100))
                        .setValue(record.userPackageID.slice(0, 100))
                )
            );

        return new ActionRowBuilder().addComponents(menu);
    }

    function createArchivedDeletePayload(records, requestedPage = 0, options) {
        const totalPages = Math.max(1, Math.ceil(records.length / MAX_SELECT_OPTIONS));
        const page = Math.min(Math.max(Number(requestedPage) || 0, 0), totalPages - 1);
        const pageRecords = records.slice(page * MAX_SELECT_OPTIONS, (page + 1) * MAX_SELECT_OPTIONS);
        const components = [createPackageSelectRow(
            pageRecords,
            'package_panel_delete_archived_select',
            '選擇要刪除的已封存包裹'
        )];
        if (totalPages > 1) {
            components.push(new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`package_panel_delete_archived_page:${page - 1}`)
                    .setLabel('上一頁')
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(page === 0),
                new ButtonBuilder()
                    .setCustomId(`package_panel_delete_archived_page:${page + 1}`)
                    .setLabel('下一頁')
                    .setStyle(ButtonStyle.Secondary)
                    .setDisabled(page === totalPages - 1)
            ));
        }
        return createPackagePayload({
            title: `${emoji} ┃ 物流追蹤 - 刪除已封存包裹`,
            description: `請選擇要刪除的包裹。選取後仍需輸入 y 確認。\n頁數：${page + 1} / ${totalPages}`
        }, components, options);
    }

    function createDeleteConfirmationModal(record) {
        return new ModalBuilder()
            .setCustomId(`package_panel_delete_confirm:${record.userPackageID}`)
            .setTitle('確認刪除已封存包裹')
            .addComponents(new ActionRowBuilder().addComponents(
                new TextInputBuilder()
                    .setCustomId('confirmation')
                    .setLabel('輸入 y 以永久刪除這筆物流追蹤')
                    .setPlaceholder(`${record.note || '無備註'}｜${record.carrierName || '未知物流'}`.slice(0, 100))
                    .setStyle(TextInputStyle.Short)
                    .setRequired(true)
                    .setMaxLength(1)
            ));
    }

    /** 建立已封存包裹操作列；喚醒與刪除都必須綁定不可省略的 package ID。 */
    function createArchivedActionsRows(record) {
        return withAddPackageRow([
            new ActionRowBuilder().addComponents(
                new ButtonBuilder()
                    .setCustomId(`package_panel_wake:${record.userPackageID}`)
                    .setLabel('恢復追蹤')
                    .setStyle(ButtonStyle.Primary),
                new ButtonBuilder()
                    .setCustomId(`package_panel_delete:${record.userPackageID}`)
                    .setLabel('刪除包裹')
                    .setStyle(ButtonStyle.Danger)
            )
        ], 'package_panel_add:detached');
    }

    function createExtraFieldsRows(id) {
        const row = new ActionRowBuilder().addComponents(
            new ButtonBuilder()
                .setCustomId(`package_panel_extra_fields:${id}`)
                .setLabel('填寫額外資訊')
                .setStyle(ButtonStyle.Primary)
        );
        return withAddPackageRow([row]);
    }

    function createExtraFieldsModal(sessionID, requirements) {
        const modal = new ModalBuilder()
            .setCustomId(`package_panel_extra_fields_modal:${sessionID}`)
            .setTitle('補填物流資訊');

        for (const requirement of requirements) {
            const input = new TextInputBuilder()
                .setCustomId(requirement.key)
                .setLabel((requirement.desc || requirement.key).slice(0, 45))
                .setStyle(TextInputStyle.Short)
                .setPlaceholder((requirement.placeholder || '').slice(0, 100))
                .setRequired(true);

            modal.addComponents(new ActionRowBuilder().addComponents(input));
        }
        return modal;
    }

    return {
        createPanelRows,
        createPackageAddModal,
        createNoteModal,
        createCarrierChoiceView,
        createCarrierChoiceRows,
        createPackageSelectRow,
        createArchivedDeletePayload,
        createDeleteConfirmationModal,
        createArchivedActionsRows,
        createExtraFieldsRows,
        createExtraFieldsModal
    };
}

module.exports = { createPackageTrackingViews, MAX_SELECT_OPTIONS, MAX_CARRIER_SELECT_OPTIONS, MAX_NOTE_LENGTH };
