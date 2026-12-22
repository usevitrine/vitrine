<script lang="ts">
  // The folded ribbon is also the first letter of the wordmark.
  let { size = 26, wordmark = true }: { size?: number; wordmark?: boolean } = $props();
  const id = $props.id(); // (each logo's own gradient)
</script>

<span class="logo" style:--size="{size}px" role="img" aria-label="Vitrine">
  <!-- The standalone ribbon uses the splash’s 64px canvas and 2px upward shift. -->
  <svg class="mark" class:standalone={!wordmark} viewBox={wordmark ? "7 13 50 42" : "0 2 64 64"} aria-hidden="true">
    <defs>
      <linearGradient id="{id}-g" x2="1" y2="1"><stop stop-color="#cba6f7"/><stop offset="1" stop-color="#f5c2e7"/></linearGradient>
      <linearGradient id="{id}-r" x2="0" y2="1"><stop stop-color="#cba6f7"/><stop offset="1" stop-color="#8662c4"/></linearGradient>
    </defs>
    <path fill="url(#{id}-r)" d="M8 14H15Q25 14 29 27L38 49Q31 59 24 48Z"/>
    <path fill="url(#{id}-g)" d="M22 44C34 44 34 14 50 14H56L40 48Q37 54 32 54Q26 54 22 44Z"/>
  </svg>
  {#if wordmark}
    <!-- Outlined lettering keeps the same weight and spacing on every device. -->
    <svg class="name" viewBox="54 12 98 31.5" fill="currentColor" aria-hidden="true">
      <circle cx="59.5" cy="17.3" r="3.35" />
      <path d="M56.5 23.5h6V43h-6z" />
      <path d="M69 23.5v-4l6-1.8v5.8h4.5V28H75v8.4q0 3.6 4.5 2v4.4q-1.5.7-4.2.7-6.3 0-6.3-6.4V28h-3v-4.5z" />
      <path d="M82.8 23.5h6V27q1.9-5 6.7-3.7v5.6q-6.7-2.2-6.7 5.8V43h-6z" />
      <circle cx="101.5" cy="17.3" r="3.35" />
      <path d="M98.5 23.5h6V43h-6z" />
      <path d="M109.5 23.5h6v3q2.2-3.5 6.4-3.5 6.4 0 6.4 8V43h-6V32q0-4.3-3.1-4.3-3.7 0-3.7 4.8V43h-6z" />
      <path fill-rule="evenodd" d="M150.6 35h-12.7q.4 4.3 5.6 4.3 3 0 5.6-1.8v4.4q-2.8 1.6-6.9 1.6-10.2 0-10.2-10.1 0-4.6 2.9-7.5 2.7-2.9 6.9-2.9 8.8 0 8.8 10zM137.9 31.4h7.1q0-4.3-3.3-4.3-3 0-3.8 4.3z" />
    </svg>
  {/if}
</span>

<style>
  .logo {
    display: inline-flex;
    align-items: center;
    line-height: 1;
  }
  .mark, .name {
    height: calc(var(--size) * 0.77);
    width: auto;
    flex: none;
  }
  .standalone {
    width: var(--size);
    height: var(--size);
  }
  .name {
    color: var(--text);
  }
</style>
