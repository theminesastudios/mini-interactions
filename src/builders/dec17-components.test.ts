import { test } from "node:test";
import assert from "node:assert/strict";
import {
	ComponentType,
	MenuActionItemStyle,
	ThumbnailSize,
} from "discord-api-types/v10";

import {
	ActionRowBuilder,
	CollapsibleBuilder,
	CollapsibleItemBuilder,
	ColorPickerBuilder,
	ContainerBuilder,
	LabelBuilder,
	MenuActionItemBuilder,
	ModalBuilder,
	OverflowMenuBuilder,
	SectionBuilder,
	TextDisplayBuilder,
	ThumbnailBuilder,
} from "./index.js";
import { normaliseInteractionMessageData } from "../utils/interactionMessageHelpers.js";

test("MenuActionItemBuilder serializes interaction and link items", () => {
	const action = new MenuActionItemBuilder()
		.setCustomId("mute")
		.setLabel("Mute")
		.setDescription("Temporarily mute the user")
		.setStyle(MenuActionItemStyle.Danger)
		.toJSON();

	assert.equal(action.type, ComponentType.MenuActionItem);
	assert.equal(action.type, 26);
	assert.equal("custom_id" in action ? action.custom_id : undefined, "mute");
	assert.equal(action.style, MenuActionItemStyle.Danger);

	const link = new MenuActionItemBuilder()
		.setLabel("Docs")
		.setURL("https://docs.discord.com")
		.toJSON();

	assert.equal(link.style, MenuActionItemStyle.Link);
	assert.equal(link.url, "https://docs.discord.com");
	assert.equal("custom_id" in link, false);
});

test("MenuActionItemBuilder validates style-specific fields", () => {
	assert.throws(
		() => new MenuActionItemBuilder().setLabel("Missing").toJSON(),
		/custom_id/,
	);
	assert.throws(
		() =>
			new MenuActionItemBuilder()
				.setStyle(MenuActionItemStyle.Link)
				.setLabel("Missing")
				.toJSON(),
		/url/,
	);
});

test("OverflowMenuBuilder serializes grouped items and enforces the total item limit", () => {
	const json = new OverflowMenuBuilder()
		.setId(7)
		.addGroup("Moderation", [
			new MenuActionItemBuilder().setCustomId("mute").setLabel("Mute"),
			new MenuActionItemBuilder()
				.setCustomId("ban")
				.setLabel("Ban")
				.setStyle(MenuActionItemStyle.Danger),
		])
		.addGroup(undefined, [
			new MenuActionItemBuilder().setLabel("Docs").setURL("https://docs.discord.com"),
		])
		.toJSON();

	assert.equal(json.type, ComponentType.OverflowMenu);
	assert.equal(json.type, 25);
	assert.equal(json.id, 7);
	assert.equal(json.groups.length, 2);
	assert.equal(json.groups[0]?.label, "Moderation");
	assert.equal(json.groups[0]?.components.length, 2);

	const section = new SectionBuilder()
		.addComponent(new TextDisplayBuilder().setContent("Choose an action"))
		.setAccessory(
			new OverflowMenuBuilder().addGroup(undefined, [
				new MenuActionItemBuilder().setCustomId("more").setLabel("More"),
			]),
		)
		.toJSON();
	assert.equal(section.accessory.type, ComponentType.OverflowMenu);

	const item = (id: string) =>
		new MenuActionItemBuilder().setCustomId(id).setLabel(id);
	assert.throws(
		() =>
			new OverflowMenuBuilder()
				.addGroup("A", [item("1"), item("2"), item("3"), item("4"), item("5")])
				.addGroup("B", [item("6"), item("7"), item("8"), item("9")])
				.toJSON(),
		/at most 8 menu action items/,
	);
});

test("CollapsibleBuilder serializes nested message components", () => {
	const collapsible = new CollapsibleBuilder()
		.setId(3)
		.addItem(
			"Details",
			[new TextDisplayBuilder().setContent("Hidden details")],
			{ description: "Open for more", expanded: true },
		)
		.toJSON();

	assert.equal(collapsible.type, ComponentType.Collapsible);
	assert.equal(collapsible.type, 24);
	assert.equal(collapsible.items[0]?.expanded, true);
	assert.equal(collapsible.items[0]?.components[0]?.type, ComponentType.TextDisplay);

	const container = new ContainerBuilder().addComponent(collapsible).toJSON();
	assert.equal(container.components[0]?.type, ComponentType.Collapsible);
});

test("CollapsibleItemBuilder validates labels, children, and empty items", () => {
	assert.throws(
		() => new CollapsibleItemBuilder().setLabel("Empty").toJSON(),
		/between 1 and 40/,
	);
	assert.throws(
		() =>
			new CollapsibleItemBuilder()
				.setLabel("Invalid")
				.addComponent({ type: ComponentType.Container, components: [] } as never)
				.toJSON(),
		/unsupported collapsible child/,
	);
});

test("ColorPickerBuilder serializes and validates RGB defaults", () => {
	const json = new ColorPickerBuilder()
		.setId(2)
		.setCustomId("accent_color")
		.setRequired(true)
		.setDefault(0x5865f2)
		.toJSON();

	assert.equal(json.type, ComponentType.ColorPicker);
	assert.equal(json.type, 28);
	assert.equal(json.default, 0x5865f2);

	assert.throws(
		() =>
			new ColorPickerBuilder()
				.setCustomId("accent_color")
				.setDefault(0x1000000)
				.toJSON(),
		/default/,
	);
});

test("ColorPickerBuilder composes with LabelBuilder and ModalBuilder", () => {
	const label = new LabelBuilder()
		.setLabel("Accent color")
		.setComponent(
			new ColorPickerBuilder()
				.setCustomId("accent_color")
				.setDefault(0x5865f2),
		)
		.toJSON();

	assert.equal(label.component.type, ComponentType.ColorPicker);

	const modal = new ModalBuilder()
		.setCustomId("team_setup")
		.setTitle("Team Setup")
		.addComponents(label)
		.toJSON();
	assert.equal(modal.components[0]?.type, ComponentType.Label);
});

test("ThumbnailBuilder supports the new size field", () => {
	const json = new ThumbnailBuilder()
		.setMedia({ url: "https://example.com/image.png" })
		.setSize(ThumbnailSize.Small)
		.toJSON();

	assert.equal(json.type, ComponentType.Thumbnail);
	assert.equal(json.size, ThumbnailSize.Small);
	assert.equal(json.size, 4);
});

test("new Components V2 payloads automatically receive the components flag", () => {
	const collapsible = new CollapsibleBuilder()
		.addItem("Details", [new TextDisplayBuilder().setContent("Hidden")]);
	const collapsiblePayload = normaliseInteractionMessageData({
		components: [collapsible],
	});
	assert.equal((collapsiblePayload?.flags as number) & 32768, 32768);

	const overflow = new OverflowMenuBuilder()
		.addGroup(undefined, [
			new MenuActionItemBuilder().setCustomId("more").setLabel("More"),
		])
		.toJSON();
	const row = new ActionRowBuilder().addComponents(overflow);
	const overflowPayload = normaliseInteractionMessageData({
		components: [row],
	});
	assert.equal((overflowPayload?.flags as number) & 32768, 32768);
});
