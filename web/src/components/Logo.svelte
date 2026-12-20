<script lang="ts">
  // The folded ribbon is also the first letter of the wordmark.
  let { size = 26, wordmark = true }: { size?: number; wordmark?: boolean } = $props();
  const id = $props.id(); // (each logo's own gradient)
</script>

<span class="logo" style:--size="{size}px" role="img" aria-label="Vitrine">
  <svg class="mark" viewBox="7 13 50 42" aria-hidden="true">
    <defs>
      <linearGradient id="{id}-g" x2="1" y2="1"><stop stop-color="#cba6f7"/><stop offset="1" stop-color="#f5c2e7"/></linearGradient>
      <linearGradient id="{id}-r" x2="0" y2="1"><stop stop-color="#cba6f7"/><stop offset="1" stop-color="#8662c4"/></linearGradient>
    </defs>
    <path fill="url(#{id}-r)" d="M8 14H15Q25 14 29 27L38 49Q31 59 24 48Z"/>
    <path fill="url(#{id}-g)" d="M22 44C34 44 34 14 50 14H56L40 48Q37 54 32 54Q26 54 22 44Z"/>
  </svg>
  {#if wordmark}<span class="name" aria-hidden="true">itrine</span>{/if}
</span>

<style>
  .logo {
    display: inline-flex;
    align-items: flex-end;
    line-height: 1;
  }
  .mark {
    width: calc(var(--size) * 0.9167);
    height: calc(var(--size) * 0.77);
    flex: none;
  }
  .name {
    /* The mark is the word's V: the rest of it sits on the same line, close to it. */
    margin-left: calc(var(--size) * -0.02);
    color: var(--text);
    font-weight: 700;
    font-size: calc(var(--size) * 0.72);
    letter-spacing: -0.01em;
    transform: translateY(calc(var(--size) * 0.06));
  }
</style>
