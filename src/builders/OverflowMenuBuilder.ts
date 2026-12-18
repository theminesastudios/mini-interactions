import {
	ComponentType,
	type APIMenuActionItemComponent,
	type APIOverflowMenuComponent,
	type APIOverflowMenuGroup,
} from "discord-api-types/v10";

import type { JSONEncodable } from "./shared.js";
import { resolveJSONEncodable } from "./shared.js";
import {
	assertStringLength,
	ValidationError,
} from "../types/validation.js";

/** Values accepted when composing menu action items. */
export type MenuActionItemComponentLike =
	| APIMenuActionItemComponent
	| JSONEncodable<APIMenuActionItemComponent>;

/** Overflow menu group data accepted by the builder. */
export type OverflowMenuGroupData = Omit<APIOverflowMenuGroup, "components"> & {
	components: MenuActionItemComponentLike[];
};

/** Shape describing initial overflow menu data accepted by the builder. */
export type OverflowMenuBuilderData = {
	id?: number;
	groups?: OverflowMenuGroupData[];
};

/** Builder for Discord overflow menu components. */
export class OverflowMenuBuilder
	implements JSONEncodable<APIOverflowMenuComponent>
{
	private data: {
		id?: number;
		groups: APIOverflowMenuGroup[];
	};

	constructor(data: OverflowMenuBuilderData = {}) {
		this.data = {
			id: data.id,
			groups: data.groups ? data.groups.map(resolveGroup) : [],
		};
	}

	/** Sets the optional component identifier. */
	setId(id: number): this {
		this.data.id = id;
		return this;
	}

	/** Replaces the menu groups. */
	setGroups(groups: OverflowMenuGroupData[]): this {
		this.data.groups = groups.map(resolveGroup);
		return this;
	}

	/** Adds a menu group. */
	addGroup(group: OverflowMenuGroupData): this;
	addGroup(
		label: string | undefined,
		components: MenuActionItemComponentLike[],
	): this;
	addGroup(
		groupOrLabel: OverflowMenuGroupData | string | undefined,
		components?: MenuActionItemComponentLike[],
	): this {
		const group =
			typeof groupOrLabel === "object" && groupOrLabel !== null
				? groupOrLabel
				: { label: groupOrLabel, components: components ?? [] };
		this.data.groups.push(resolveGroup(group));
		return this;
	}

	/** Serialises the builder into an API compatible overflow menu payload. */
	toJSON(): APIOverflowMenuComponent {
		const groups = this.data.groups.map((group) => ({
			label: group.label,
			components: group.components.map((component) => ({ ...component })),
		}));

		if (groups.length < 1 || groups.length > 8) {
			throw new ValidationError(
				"OverflowMenuBuilder",
				"groups",
				"must contain between 1 and 8 groups",
			);
		}

		let itemCount = 0;
		for (const [index, group] of groups.entries()) {
			if (group.label !== undefined) {
				assertStringLength(
					"OverflowMenuBuilder",
					`groups[${index}].label`,
					group.label,
					1,
					80,
				);
			}
			if (group.components.length < 1 || group.components.length > 8) {
				throw new ValidationError(
					"OverflowMenuBuilder",
					`groups[${index}].components`,
					"must contain between 1 and 8 menu action items",
				);
			}
			itemCount += group.components.length;
		}

		if (itemCount > 8) {
			throw new ValidationError(
				"OverflowMenuBuilder",
				"groups",
				"must contain at most 8 menu action items across all groups",
			);
		}

		return {
			type: ComponentType.OverflowMenu,
			id: this.data.id,
			groups,
		};
	}
}

function resolveGroup(group: OverflowMenuGroupData): APIOverflowMenuGroup {
	return {
		label: group.label,
		components: group.components.map((component) => ({
			...resolveJSONEncodable<APIMenuActionItemComponent>(component),
		})),
	};
}
