<!--
SPDX-FileCopyrightText: syuilo and misskey-project
SPDX-License-Identifier: AGPL-3.0-only
-->

<template>
<PageWithHeader :actions="headerActions" :tabs="headerTabs">
	<div class="_spacer" style="--MI_SPACER-w: 700px;">
		<div v-if="channelId == null || channel != null" class="_gaps_m">
			<MkInput v-model="name">
				<template #label>{{ i18n.ts.name }}</template>
			</MkInput>

			<MkTextarea v-model="description" mfmAutocomplete :mfmPreview="true">
				<template #label>{{ i18n.ts.description }}</template>
			</MkTextarea>

			<MkColorInput v-model="color">
				<template #label>{{ i18n.ts.color }}</template>
			</MkColorInput>

			<MkSwitch v-model="isSensitive">
				<template #label>{{ i18n.ts.sensitive }}</template>
			</MkSwitch>

			<MkSwitch v-model="allowRenoteToExternal">
				<template #label>{{ i18n.ts._channel.allowRenoteToExternal }}</template>
			</MkSwitch>

			<MkSwitch v-model="isLocalOnly">
				<template #label>{{ i18n.ts._channel.isLocalOnly }}</template>
			</MkSwitch>

			<MkSwitch v-model="isUnlisted">
				<template #label>{{ i18n.ts._channel.isUnlisted }}</template>
				<template #caption>{{ i18n.ts._channel.isUnlistedDescription }}</template>
			</MkSwitch>

			<MkSwitch v-model="isFollowApprovalRequired">
				<template #label>{{ i18n.ts._channel.isFollowApprovalRequired }}</template>
				<template #caption>{{ i18n.ts._channel.isFollowApprovalRequiredDescription }}</template>
			</MkSwitch>

			<div>
				<MkButton v-if="bannerId == null" @click="setBannerImage"><i class="ti ti-plus"></i> {{ i18n.ts._channel.setBanner }}</MkButton>
				<div v-else-if="bannerUrl">
					<img :src="bannerUrl" style="width: 100%;"/>
					<MkButton @click="removeBannerImage()"><i class="ti ti-trash"></i> {{ i18n.ts._channel.removeBanner }}</MkButton>
				</div>
			</div>

			<MkFolder :defaultOpen="true">
				<template #label>{{ i18n.ts.pinnedNotes }}</template>

				<div class="_gaps">
					<MkButton primary rounded @click="addPinnedNote()"><i class="ti ti-plus"></i></MkButton>

					<MkDraggable
						:modelValue="pinnedNoteIds.map(id => ({ id }))"
						direction="vertical"
						manualDragStart
						@update:modelValue="v => pinnedNoteIds = v.map(x => x.id)"
					>
						<template #default="{ item, dragStart }">
							<div :class="$style.pinnedNote">
								<button class="_button" :class="$style.pinnedNoteHandle" tabindex="-1" :draggable="true" @dragstart.stop="dragStart"><i class="ti ti-menu"></i></button>
								{{ item.id }}
								<button class="_button" :class="$style.pinnedNoteRemove" @click="removePinnedNote(item.id)"><i class="ti ti-x"></i></button>
							</div>
						</template>
					</MkDraggable>
				</div>
			</MkFolder>

			<MkFolder v-if="isRoot" :defaultOpen="true">
				<template #label>{{ i18n.ts._channel.collaborators }}</template>
				<div class="_gaps">
					<MkButton @click="addUser()">
						{{ i18n.ts._channel.addCollaborator }}
					</MkButton>
					<div v-for="( user, i ) in collaboratorUsers" :key="user.id" :class="$style.userItem">
						<div :class="$style.userItemMain">
							<MkA :class="$style.userItemMainBody" :to="`${userPage(user)}`">
								<MkUserCardMini :user="user"/>
							</MkA>
							<button class="_button" :class="$style.unassign" @click="collaboratorUserDelete(i)"><i class="ti ti-x"></i></button>
						</div>
					</div>
				</div>
			</MkFolder>

			<MkFolder v-if="isRoot">
				<template #label>{{ i18n.ts._channel.dangerSettings }}</template>

				<MkButton style="margin: 16px" danger @click="transferAdmin()">
					{{ i18n.ts._channel.transferAdminConfirmTitle }}
				</MkButton>
				<MkButton v-if="channelId" style="margin: 16px" danger @click="archive()"><i class="ti ti-trash"></i> {{ i18n.ts.archive }}</MkButton>
			</MkFolder>

			<div class="_buttons">
				<MkButton primary @click="save()"><i class="ti ti-device-floppy"></i> {{ channelId ? i18n.ts.save : i18n.ts.create }}</MkButton>
				<MkButton v-if="channelId && !isRoot" danger @click="archive()"><i class="ti ti-trash"></i> {{ i18n.ts.archive }}</MkButton>
			</div>
		</div>
	</div>
</PageWithHeader>
</template>

<script lang="ts" setup>
import { computed, ref, watch } from 'vue';
import * as Misskey from 'misskey-js';
import MkButton from '@/components/MkButton.vue';
import MkInput from '@/components/MkInput.vue';
import MkColorInput from '@/components/MkColorInput.vue';
import { selectFile } from '@/utility/drive.js';
import * as os from '@/os.js';
import { misskeyApi } from '@/utility/misskey-api.js';
import { userChannelFollowingsCache, userChannelsCache } from '@/cache.js';
import { definePage } from '@/page.js';
import { i18n } from '@/i18n.js';
import MkFolder from '@/components/MkFolder.vue';
import MkSwitch from '@/components/MkSwitch.vue';
import MkTextarea from '@/components/MkTextarea.vue';
import MkDraggable from '@/components/MkDraggable.vue';
import { useRouter } from '@/router.js';
import { $i, iAmModerator } from '@/i.js';
import { userPage } from '@@/js/user.js';
import MkUserCardMini from '@/components/MkUserCardMini.vue';

const router = useRouter();

const props = defineProps<{
	channelId?: string;
}>();

const channel = ref<Misskey.entities.Channel | null>(null);
const name = ref<string>('');
const description = ref<string | null>(null);
const bannerUrl = ref<string | null>(null);
const bannerId = ref<string | null>(null);
const color = ref('#000000');
const isSensitive = ref(false);
const allowRenoteToExternal = ref(true);
const isLocalOnly = ref(false);
const isUnlisted = ref(false);
const isFollowApprovalRequired = ref(false);
const pinnedNoteIds = ref<Misskey.entities.Note['id'][]>([]);
const isRoot = ref(false);
const collaboratorUsers = ref<Misskey.entities.User[]>([]);

watch(() => bannerId.value, async () => {
	if (bannerId.value == null) {
		bannerUrl.value = null;
	} else {
		bannerUrl.value = (await misskeyApi('drive/files/show', {
			fileId: bannerId.value,
		})).url;
	}
});

async function fetchChannel() {
	if (props.channelId == null) return;

	const result = await misskeyApi('channels/show', {
		channelId: props.channelId,
	});

	name.value = result.name;
	description.value = result.description;
	bannerId.value = result.bannerId;
	bannerUrl.value = result.bannerUrl;
	isSensitive.value = result.isSensitive;
	pinnedNoteIds.value = result.pinnedNoteIds;
	color.value = result.color;
	allowRenoteToExternal.value = result.allowRenoteToExternal;
	isLocalOnly.value = result.isLocalOnly;
	isUnlisted.value = result.isUnlisted;
	isFollowApprovalRequired.value = result.isFollowApprovalRequired;
	if (result.collaboratorIds && result.collaboratorIds.length > 0) {
		try {
			const users = await misskeyApi('users/show', { userIds: result.collaboratorIds });
			collaboratorUsers.value = Array.isArray(users) ? users : [users];
		} catch {
			collaboratorUsers.value = [];
		}
	} else {
		collaboratorUsers.value = [];
	}
	isRoot.value = ($i && $i.id === result.userId) || iAmModerator;

	channel.value = result;
}

fetchChannel();

async function addPinnedNote() {
	const { canceled, result: value } = await os.inputText({
		title: i18n.ts.noteIdOrUrl,
	});
	if (canceled || value == null) return;
	const fromUrl = value.includes('/') ? value.split('/').pop() : null;
	const note = await os.apiWithDialog('notes/show', {
		noteId: fromUrl ?? value,
	});
	pinnedNoteIds.value.unshift(note.id);
}

function removePinnedNote(id: string) {
	pinnedNoteIds.value = pinnedNoteIds.value.filter(x => x !== id);
}

function transferAdmin() {
	if (props.channelId == null) return;
	os.selectUser({ includeSelf: true, localOnly: true }).then(user => {
		os.confirm({
			type: 'warning',
			title: i18n.ts._channel.transferAdminConfirmTitle,
			text: i18n.tsx._channel.transferAdminConfirmDescription({ user: user.username }),
		}).then(({ canceled }) => {
			if (canceled) return;
			os.confirm({
				type: 'warning',
				title: i18n.ts._channel.transferAdminConfirmTitle,
				text: i18n.ts._channel.transferAdminReConfirmDescription,
			}).then(({ canceled: a }) => {
				if (a) return;

				misskeyApi('channels/update', {
					channelId: props.channelId!,
					transferAdminUserId: user.id,
				}).then(() => {
					os.success();
				});
			});
		});
	});
}

function addUser() {
	os.selectUser({ includeSelf: true, localOnly: true }).then(user => {
		collaboratorUsers.value = [
			...collaboratorUsers.value,
			user,
		];
		save();
	});
}

function collaboratorUserDelete(i: number) {
	collaboratorUsers.value.splice(i, 1);
	save();
}

function deleteChannelListCaches() {
	userChannelsCache.delete();
	userChannelFollowingsCache.delete();
}

function save() {
	const params = {
		name: name.value,
		description: description.value,
		bannerId: bannerId.value,
		color: color.value,
		isSensitive: isSensitive.value,
		allowRenoteToExternal: allowRenoteToExternal.value,
		isLocalOnly: isLocalOnly.value,
		isUnlisted: isUnlisted.value,
		isFollowApprovalRequired: isFollowApprovalRequired.value,
	} satisfies Misskey.entities.ChannelsCreateRequest;

	if (props.channelId != null) {
		os.apiWithDialog('channels/update', {
			...params,
			channelId: props.channelId,
			pinnedNoteIds: pinnedNoteIds.value,
			...(isRoot.value ? { collaboratorIds: collaboratorUsers.value.map(x => x.id) } : {}),
		}).then(deleteChannelListCaches);
	} else {
		os.apiWithDialog('channels/create', params).then(created => {
			deleteChannelListCaches();
			router.push('/channels/:channelId', {
				params: {
					channelId: created.id,
				},
			});
		});
	}
}

async function archive() {
	if (props.channelId == null) return;

	const { canceled } = await os.confirm({
		type: 'warning',
		title: i18n.tsx.channelArchiveConfirmTitle({ name: name.value }),
		text: i18n.ts.channelArchiveConfirmDescription,
	});
	if (canceled) return;

	misskeyApi('channels/update', {
		channelId: props.channelId,
		isArchived: true,
	}).then(() => {
		deleteChannelListCaches();
		os.success();
	});
}

function setBannerImage(evt: PointerEvent) {
	selectFile({
		anchorElement: evt.currentTarget ?? evt.target,
		multiple: false,
	}).then(file => {
		bannerId.value = file.id;
	});
}

function removeBannerImage() {
	bannerId.value = null;
}

const headerActions = computed(() => []);

const headerTabs = computed(() => []);

definePage(() => ({
	title: props.channelId ? i18n.ts._channel.edit : i18n.ts._channel.create,
	icon: 'ti ti-device-tv',
}));
</script>

<style lang="scss" module>
.pinnedNote {
	position: relative;
	display: block;
	line-height: 2.85rem;
	text-overflow: ellipsis;
	overflow: hidden;
	white-space: nowrap;
	color: var(--MI_THEME-navFg);
}

.pinnedNoteRemove {
	position: absolute;
	z-index: 10000;
	width: 32px;
	height: 32px;
	color: #ff2a2a;
	right: 8px;
	opacity: 0.8;
}

.pinnedNoteHandle {
	cursor: move;
	width: 32px;
	height: 32px;
	margin: 0 8px;
	opacity: 0.5;
}
</style>
