import {
	ComponentType,
	type APICollapsibleComponent,
	type APICollapsibleItem,
	type APIComponentInCollapsibleItem,
} from "discord-api-types/v10";

import type { JSONEncodable } from "./shared.js";
import { resolveJSONEncodable } from "./shared.js";
import {
	assertDefined,
	assertStringLength,
	ValidationError,
} from "../types/validation.js";

/** Values accepted when composing collapsible item children. */
export type CollapsibleChildComponentLike =
	| APIComponentInCollapsibleItem
	| JSONEncodable<APIComponentInCollapsibleItem>;

/** Shape describing initial collapsible item data accepted by the builder. */
export type CollapsibleItemBuilderData = Partial<
	Omit<APICollapsibleItem, "components">
> & {
	components?: CollapsibleChildComponentLike[];
};

/** Values accepted when composing collapsible items. */
export type CollapsibleItemLike =
	| APICollapsibleItem
	| JSONEncodable<APICollapsibleItem>;

/** Shape describing initial collapsible data accepted by the builder. */
export type CollapsibleBuilderData = Partial<
	Omit<APICollapsibleComponent, "items">
> & {
	items?: CollapsibleItemLike[];
};

const COLLAPSIBLE_CHILD_TYPES = new Set<number>([
	ComponentType.ActionRow,
	ComponentType.Section,
	ComponentType.TextDisplay,
	ComponentType.MediaGallery,
	ComponentType.File,
	ComponentType.Separator,
]);

/** Builder for one expandable item inside a Discord collapsible component. */
export class CollapsibleItemBuilder implements JSONEncodable<APICollapsibleItem> {
	private data: {
		label?: string;
		description?: string;
		expanded?: boolean;
		components: APIComponentInCollapsibleItem[];
	};

	constructor(data: CollapsibleItemBuilderData = {}) {
		this.data = {
			label: data.label,
			description: data.description,
			expanded: data.expanded,
			components: data.components
				? data.components.map(resolveCollapsibleChild)
				: [],
		};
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

	/** Sets whether the item starts expanded. */
	setExpanded(expanded: boolean): this {
		this.data.expanded = expanded;
		return this;
	}

	/** Replaces the components shown when the item is expanded. */
	setComponents(components: CollapsibleChildComponentLike[]): this {
		this.data.components = components.map(resolveCollapsibleChild);
		return this;
	}

	/** Adds a component shown when the item is expanded. */
	addComponent(component: CollapsibleChildComponentLike): this {
		this.data.components.push(resolveCollapsibleChild(component));
		return this;
	}

	/** Serialises the item payload. */
	toJSON(): APICollapsibleItem {
		const label = assertDefined("CollapsibleItemBuilder", "label", this.data.label);
		const item: APICollapsibleItem = {
			label,
			description: this.data.description,
			expanded: this.data.expanded,
			components: this.data.components.map((component) => ({ ...component })),
		};
		validateCollapsibleItem(item, "CollapsibleItemBuilder");
		return item;
	}
}

/** Builder for Discord collapsible message components. */
export class CollapsibleBuilder
	implements JSONEncodable<APICollapsibleComponent>
{
	private data: {
		id?: number;
		items: APICollapsibleItem[];
	};

	constructor(data: CollapsibleBuilderData = {}) {
		this.data = {
			id: data.id,
			items: data.items ? data.items.map(resolveCollapsibleItem) : [],
		};
	}

	/** Sets the optional component identifier. */
	setId(id: number): this {
		this.data.id = id;
		return this;
	}

	/** Replaces the collapsible items. */
	setItems(items: CollapsibleItemLike[]): this {
		this.data.items = items.map(resolveCollapsibleItem);
		return this;
	}

	/** Adds a collapsible item. */
	addItem(item: CollapsibleItemLike): this;
	addItem(
		label: string,
		components: CollapsibleChildComponentLike[],
		options?: { description?: string; expanded?: boolean },
	): this;
	addItem(
		itemOrLabel: CollapsibleItemLike | string,
		components?: CollapsibleChildComponentLike[],
		options?: { description?: string; expanded?: boolean },
	): this {
		const item =
			typeof itemOrLabel === "string"
				? {
						label: itemOrLabel,
						description: options?.description,
						expanded: options?.expanded,
						components: (components ?? []).map(resolveCollapsibleChild),
				  }
				: resolveCollapsibleItem(itemOrLabel);
		this.data.items.push(item);
		return this;
	}

	/** Serialises the builder into an API compatible collapsible payload. */
	toJSON(): APICollapsibleComponent {
		const items = this.data.items.map((item) => ({
			...item,
			components: item.components.map((component) => ({ ...component })),
		}));

		if (items.length < 1 || items.length > 10) {
			throw new ValidationError(
				"CollapsibleBuilder",
				"items",
				"must contain between 1 and 10 items",
			);
		}

		for (const [index, item] of items.entries()) {
			validateCollapsibleItem(item, "CollapsibleBuilder", `items[${index}]`);
		}

		return {
			type: ComponentType.Collapsible,
			id: this.data.id,
			items,
		};
	}
}

function resolveCollapsibleItem(item: CollapsibleItemLike): APICollapsibleItem {
	const resolved = resolveJSONEncodable<APICollapsibleItem>(item);
	return {
		...resolved,
		components: resolved.components.map((component) => ({ ...component })),
	};
}

function resolveCollapsibleChild(
	component: CollapsibleChildComponentLike,
): APIComponentInCollapsibleItem {
	return { ...resolveJSONEncodable<APIComponentInCollapsibleItem>(component) };
}

function validateCollapsibleItem(
	item: APICollapsibleItem,
	builder: string,
	fieldPrefix = "",
): void {
	const field = (name: string) => (fieldPrefix ? `${fieldPrefix}.${name}` : name);
	assertStringLength(builder, field("label"), item.label, 1, 100);
	if (item.description !== undefined) {
		assertStringLength(builder, field("description"), item.description, 1, 100);
	}
	if (item.components.length < 1 || item.components.length > 40) {
		throw new ValidationError(
			builder,
			field("components"),
			"must contain between 1 and 40 components",
		);
	}
	for (const [index, component] of item.components.entries()) {
		if (!COLLAPSIBLE_CHILD_TYPES.has(component.type)) {
			throw new ValidationError(
				builder,
				field(`components[${index}].type`),
				`unsupported collapsible child component type ${component.type}`,
			);
		}
	}
}
