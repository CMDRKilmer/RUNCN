<script setup lang="ts">
const model = defineModel<string>();

const { editable = false } = defineProps<{ editable?: boolean }>();

const editableRef = useTemplateRef<HTMLSpanElement>('editableEl');
const inputRef = useTemplateRef<HTMLInputElement>('input');
const inputValue = ref('');
const isEditing = ref(false);

function onHeaderClick() {
  isEditing.value = true;
  inputValue.value = model.value ?? '';
  void nextTick(() => {
    inputRef.value?.focus();
    inputRef.value?.select();
  });
}

function finishEditing(restoreFocus: boolean) {
  isEditing.value = false;
  if (restoreFocus) {
    void nextTick(() => editableRef.value?.focus());
  }
}

function onEnterPress() {
  const trimmed = inputValue.value.trim();
  if (trimmed.length > 0) {
    model.value = trimmed;
  }
  finishEditing(true);
}

function onCancel() {
  finishEditing(true);
}

function onInputKeyDown(e: KeyboardEvent) {
  if (e.isComposing) {
    return;
  }
  if (e.key === 'Enter') {
    e.preventDefault();
    onEnterPress();
  } else if (e.key === 'Escape') {
    e.preventDefault();
    onCancel();
  }
}

function onBlur() {
  if (isEditing.value) {
    finishEditing(false);
  }
}
</script>

<template>
  <div :class="[$style.heading, C.fonts.fontHeaders, C.type.typeVeryLarge]">
    <template v-if="editable">
      <span
        v-if="!isEditing"
        ref="editableEl"
        role="button"
        tabindex="0"
        :class="$style.editable"
        @click="onHeaderClick"
        @keydown.enter.prevent="onHeaderClick"
        @keydown.space.prevent="onHeaderClick">
        {{ model }}
      </span>
      <input
        v-if="isEditing"
        ref="input"
        v-model="inputValue"
        :class="$style.input"
        autocomplete="off"
        type="text"
        placeholder=""
        @keydown="onInputKeyDown"
        @blur="onBlur" />
    </template>
    <template v-else>
      <slot />
    </template>
  </div>
</template>

<style module>
.heading {
  margin: 0;
  font-weight: normal;
}

.editable {
  display: inline-block;
  padding: 1px 5px;
  margin: -1px -5px;
  border-radius: var(--rp-ctrl-radius);
  cursor: pointer;
  transition: background-color 110ms ease;
}

.editable:hover {
  background-color: var(--rp-pop-hover);
}

.editable:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--rp-ctrl-ring);
}

.input {
  width: 160px;
  padding: 1px 6px 2px;
  text-align: left;
  text-transform: none;
  border: 1px solid var(--rp-ctrl-focus);
  border-radius: var(--rp-ctrl-radius);
  background-color: var(--rp-ctrl-bg);
  color: var(--rp-ctrl-text);
  box-shadow: 0 0 0 2px var(--rp-ctrl-ring);
  outline: none;
}
</style>
