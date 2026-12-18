import {
	ComponentType,
	type APIColorPickerComponent,
} from "discord-api-types/v10";

import type { JSONEncodable } from "./shared.js";
import {
	assertDefined,
	assertRange,
	assertStringLength,
} from "../types/validation.js";

/** Shape describing initial color picker data accepted by the builder. */
export type ColorPickerBuilderData = {
	id?: number;
	customId?: string;
	required?: boolean;
	default?: number;
};

/** Builder for Discord modal color picker components. */
export class ColorPickerBuilder
	implements JSONEncodable<APIColorPickerComponent>
{
	private readonly data: ColorPickerBuilderData;

	constructor(data: ColorPickerBuilderData = {}) {
		this.data = { ...data };
	}

	/** Sets the optional component identifier. */
	setId(id: number): this {
		this.data.id = id;
		return this;
	}

	/** Sets the unique custom identifier for the color picker interaction. */
	setCustomId(customId: string): this {
		this.data.customId = customId;
		return this;
	}

	/** Sets whether a color is required before the modal can be submitted. */
	setRequired(required: boolean): this {
		this.data.required = required;
		return this;
	}

	/** Sets or clears the pre-selected RGB color integer. */
	setDefault(color: number | null | undefined): this {
		if (color === null || color === undefined) {
			delete this.data.default;
		} else {
			this.data.default = color;
		}
		return this;
	}

	/** Serialises the builder into an API compatible color picker payload. */
	toJSON(): APIColorPickerComponent {
		const customId = assertDefined(
			"ColorPickerBuilder",
			"custom_id",
			this.data.customId,
		);
		assertStringLength("ColorPickerBuilder", "custom_id", customId, 1, 100);
		if (this.data.default !== undefined) {
			assertRange(
				"ColorPickerBuilder",
				"default",
				this.data.default,
				0,
				0xffffff,
			);
		}

		return {
			type: ComponentType.ColorPicker,
			id: this.data.id,
			custom_id: customId,
			required: this.data.required,
			default: this.data.default,
		};
	}
}
