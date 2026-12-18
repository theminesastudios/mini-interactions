import {
	ComponentType,
	MenuActionItemStyle,
	type APIMenuActionItemComponent,
	type APIMessageComponentEmoji,
} from "discord-api-types/v10";

import type { JSONEncodable } from "./shared.js";
import {
	assertDefined,
	assertStringLength,
	ValidationError,
} from "../types/validation.js";

/** Shape describing initial menu action item data accepted by the builder. */
export type MenuActionItemBuilderData = {
	id?: number;
	style?: MenuActionItemStyle;
	label?: string;
	description?: string;
	customId?: string;
	url?: string;
	disabled?: boolean;
	emoji?: APIMessageComponentEmoji;
};

/** Builder for Discord overflow menu action items. */
export class MenuActionItemBuilder
	implements JSONEncodable<APIMenuActionItemComponent>
{
	private data: Required<Pick<MenuActionItemBuilderData, "style">> &
		Omit<MenuActionItemBuilderData, "style">;

	constructor(data: MenuActionItemBuilderData = {}) {
		this.data = {
			id: data.id,
			style:
				data.style ??
				(data.url ? MenuActionItemStyle.Link : MenuActionItemStyle.Default),
			label: data.label,
			description: data.description,
			customId: data.customId,
			url: data.url,
			disabled: data.disabled,
			emoji: data.emoji ? { ...data.emoji } : undefined,
		};
	}

	/** Sets the optional component identifier. */
	setId(id: number): this {
		this.data.id = id;
		return this;
	}

	/** Sets the menu action item style. */
	setStyle(style: MenuActionItemStyle): this {
		this.data.style = style;
		return this;
	}

	/** Sets or clears the item label. */
	setLabel(label: string | null | undefined): this {
		this.data.label = label ?? undefined;
		return this;
	}

	/** Sets or clears the item description. */
	setDescription(description: string | null | undefined): this {
		this.data.description = description ?? undefined;
		return this;
	}

	/** Sets or clears the item emoji. */
	setEmoji(emoji: APIMessageComponentEmoji | null | undefined): this {
		this.data.emoji = emoji ? { ...emoji } : undefined;
		return this;
	}

	/** Configures the item as an interaction action. */
	setCustomId(customId: string): this {
		this.data.customId = customId;
		this.data.url = undefined;
		if (this.data.style === MenuActionItemStyle.Link) {
			this.data.style = MenuActionItemStyle.Default;
		}
		return this;
	}

	/** Configures the item as a link action. */
	setURL(url: string): this {
		this.data.url = url;
		this.data.customId = undefined;
		this.data.style = MenuActionItemStyle.Link;
		return this;
	}

	/** Toggles whether the item is disabled. */
	setDisabled(disabled: boolean): this {
		this.data.disabled = disabled;
		return this;
	}

	/** Serialises the builder into an API compatible menu action item payload. */
	toJSON(): APIMenuActionItemComponent {
		const label = assertDefined("MenuActionItemBuilder", "label", this.data.label);
		assertStringLength("MenuActionItemBuilder", "label", label, 1, 80);
		if (this.data.description !== undefined) {
			assertStringLength(
				"MenuActionItemBuilder",
				"description",
				this.data.description,
				1,
				100,
			);
		}

		const shared = {
			type: ComponentType.MenuActionItem,
			id: this.data.id,
			label,
			description: this.data.description,
			emoji: this.data.emoji ? { ...this.data.emoji } : undefined,
			disabled: this.data.disabled,
		} as const;

		if (this.data.style === MenuActionItemStyle.Link) {
			const url = assertDefined("MenuActionItemBuilder", "url", this.data.url);
			assertStringLength("MenuActionItemBuilder", "url", url, 1, 512);
			if (this.data.customId) {
				throw new ValidationError(
					"MenuActionItemBuilder",
					"custom_id",
					"link items cannot have a custom_id",
				);
			}

			return {
				...shared,
				style: MenuActionItemStyle.Link,
				url,
			};
		}

		if (this.data.url) {
			throw new ValidationError(
				"MenuActionItemBuilder",
				"url",
				"non-link items cannot have a url",
			);
		}

		const customId = assertDefined(
			"MenuActionItemBuilder",
			"custom_id",
			this.data.customId,
		);
		assertStringLength(
			"MenuActionItemBuilder",
			"custom_id",
			customId,
			1,
			100,
		);

		return {
			...shared,
			style: this.data.style,
			custom_id: customId,
		};
	}
}
