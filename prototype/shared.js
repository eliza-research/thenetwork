(function (global) {
  "use strict";

  const BRANDS = {
    network: {
      id: "network",
      app: "ntwrk",
      name: "The Network",
      domain: "ntwrk.party",
      keyword: "network",
      access: "InviteOnly",
      logo: "GraphMark",
      headlineLead: "Build your ",
      headlineMark: "network",
      headlineTail: ".",
      skill: "ntwrk-party",
      defaultLane: "Friendship",
      defaultLanes: ["Dating", "Friendship", "Business"],
      phoneDisplay: "(646) 555-0199",
      smsNumber: "+16465550199",
      consentSender: "The Network",
      consentWhat: "introductions, plans, and updates",
    },
    slop: {
      id: "slop",
      app: "slop",
      name: "slop.date",
      domain: "slop.date",
      keyword: "slop",
      access: "OpenJoin",
      logo: "HeartMark",
      headlineLead: "Let your agent find you the perfect ",
      headlineMark: "date",
      headlineTail: ".",
      skill: "slop-date",
      defaultLane: "Dating",
      defaultLanes: ["Dating"],
      phoneDisplay: "(646) 555-0199",
      smsNumber: "+16465550199",
      consentSender: "slop.date",
      consentWhat: "date introductions, plans, and updates",
    },
    peon: {
      id: "peon",
      app: "peon",
      name: "peon.biz",
      domain: "peon.biz",
      keyword: "peon",
      access: "OpenJoin",
      logo: "NecktieMark",
      headlineLead: "Let your agent find you the perfect ",
      headlineMark: "job",
      headlineTail: ".",
      skill: "peon-biz",
      defaultLane: "Business",
      defaultLanes: ["Business"],
      phoneDisplay: "(646) 555-0199",
      smsNumber: "+16465550199",
      consentSender: "peon.biz",
      consentWhat: "work introductions, roles, and updates",
    },
    friends: {
      id: "friends",
      app: "friends",
      name: "friends.help",
      domain: "friends.help",
      keyword: "friends",
      access: "OpenJoin",
      logo: "TwoCirclesMark",
      headlineLead: "Let your agent find your best ",
      headlineMark: "friends",
      headlineTail: ".",
      skill: "friends-help",
      defaultLane: "Friendship",
      defaultLanes: ["Friendship"],
      phoneDisplay: "(646) 555-0199",
      smsNumber: "+16465550199",
      consentSender: "friends.help",
      consentWhat: "friend group introductions, plans, and updates",
    },
  };

  // Exact 9 agents in fixed order (spec/landingEntry.md) with exact monochrome paths from agentLogos.ts
  const AGENTS = [
    {
      id: "ChatGpt",
      name: "ChatGPT",
      kind: "OpensWithPrompt",
      desktopOnly: false,
      viewBox: "0 0 24 24",
      evenOdd: true,
      url: (q) => `https://chatgpt.com/?q=${encodeURIComponent(q)}`,
      paths: ["M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"],
    },
    {
      id: "Claude",
      name: "Claude",
      kind: "OpensWithPrompt",
      desktopOnly: false,
      viewBox: "0 0 24 24",
      evenOdd: true,
      url: (q) => `https://claude.ai/new?q=${encodeURIComponent(q)}`,
      paths: ["M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z"],
    },
    {
      id: "Grok",
      name: "Grok",
      kind: "OpensWithPrompt",
      desktopOnly: false,
      viewBox: "0 0 24 24",
      evenOdd: true,
      url: (q) => `https://grok.com/?q=${encodeURIComponent(q)}`,
      paths: ["M9.27 15.29l7.978-5.897c.391-.29.95-.177 1.137.272.98 2.369.542 5.215-1.41 7.169-1.951 1.954-4.667 2.382-7.149 1.406l-2.711 1.257c3.889 2.661 8.611 2.003 11.562-.953 2.341-2.344 3.066-5.539 2.388-8.42l.006.007c-.983-4.232.242-5.924 2.75-9.383.06-.082.12-.164.179-.248l-3.301 3.305v-.01L9.267 15.292M7.623 16.723c-2.792-2.67-2.31-6.801.071-9.184 1.761-1.763 4.647-2.483 7.166-1.425l2.705-1.25a7.808 7.808 0 00-1.829-1A8.975 8.975 0 005.984 5.83c-2.533 2.536-3.33 6.436-1.962 9.764 1.022 2.487-.653 4.246-2.34 6.022-.599.63-1.199 1.259-1.682 1.925l7.62-6.815"],
    },
    {
      id: "Muse",
      name: "Muse",
      kind: "CopyOnly",
      desktopOnly: false,
      viewBox: "0 0 100 100",
      evenOdd: false,
      url: null,
      paths: ["M24.6257 16.1214C28.2365 16.1214 30.8187 18.9408 30.8187 23.3643C30.8185 27.7868 30.1055 31.7765 28.9225 40.2466C28.0743 46.1813 26.62 55.2418 26.0132 59.0088C27.1782 56.7815 29.9074 51.5757 30.3914 50.5982C36.1081 39.061 42.0657 28.7544 43.7826 26.0254C46.0594 22.382 48.062 20.9229 51.1597 20.9229C52.7685 20.923 54.6826 21.7357 55.6315 22.819C56.9178 24.2895 57.1859 26.6602 57.1411 29.244C57.0738 33.2073 56.5599 39.5264 55.8553 46.5698C55.5416 49.7057 54.9365 56.1066 54.5288 60.4004C58.1883 53.8532 64.9609 41.8109 67.6921 37.6058C70.0727 33.9402 72.466 31.5797 75.6836 31.5796C78.4595 31.5796 81.8809 33.5416 81.6772 38.7573C81.3774 46.4556 80.2673 63.2232 79.7607 70.7479C83.1662 65.7913 87.6377 58.4543 89.3148 55.6966C91.0104 52.908 92.75 50.6542 95.3898 50.5778C98.0987 50.4995 99.913 52.341 99.9959 55.1839C100.078 58.0277 98.3835 61.2256 96.1344 64.856C93.6937 68.7957 90.9621 73.0123 87.6383 76.9491C84.3148 80.8856 81.2604 83.8782 76.5991 83.8786C72.4243 83.8786 69.4869 81.1043 69.283 76.0254C69.1768 73.364 69.6804 67.6405 70.0602 63.1673C70.5 57.9875 71.0315 52.9861 71.403 49.6786C67.7337 56.3979 60.0101 70.4676 56.5348 75.9603C53.1343 81.3339 51.4774 83.2269 47.8882 83.2275C44.2977 83.2275 42.7226 80.6416 42.6717 76.7497C42.6142 72.5285 45.7852 47.1821 46.8587 38.737C45.1183 42.4616 40.839 51.6056 38.1551 57.0435C35.5587 62.3055 31.204 71.3978 28.0436 76.6357C25.7668 80.4094 23.2092 83.2273 19.4173 83.2275C15.6252 83.2275 13.4847 80.6784 13.4847 76.5788C13.4847 72.4794 14.6716 65.6492 15.9465 57.1777C16.5839 53.0781 17.3108 48.6133 18.1315 43.8761C18.7324 40.448 19.7764 34.4169 20.4183 30.7129C17.502 35.2539 12.2536 43.4278 10.6567 45.8903C8.88113 48.6291 7.28747 50.626 4.64681 50.6266C1.7329 50.6266 0.000532901 48.3522 0 45.7113C0 43.0703 1.34323 41.0344 3.52376 37.4512C6.32403 32.8465 11.3578 26.57 14.1154 23.2747C17.3656 19.3912 20.6139 16.1219 24.6257 16.1214Z"],
    },
    {
      id: "Gemini",
      name: "Gemini",
      kind: "OpensForPaste",
      desktopOnly: false,
      viewBox: "0 0 24 24",
      evenOdd: true,
      url: (q) => `https://gemini.google.com/app?q=${encodeURIComponent(q)}`,
      paths: ["M20.616 10.835a14.147 14.147 0 01-4.45-3.001 14.111 14.111 0 01-3.678-6.452.503.503 0 00-.975 0 14.134 14.134 0 01-3.679 6.452 14.155 14.155 0 01-4.45 3.001c-.65.28-1.318.505-2.002.678a.502.502 0 000 .975c.684.172 1.35.397 2.002.677a14.147 14.147 0 014.45 3.001 14.112 14.112 0 013.679 6.453.502.502 0 00.975 0c.172-.685.397-1.351.677-2.003a14.145 14.145 0 013.001-4.45 14.113 14.113 0 016.453-3.678.503.503 0 000-.975 13.245 13.245 0 01-2.003-.678z"],
    },
    {
      id: "Perplexity",
      name: "Perplexity",
      kind: "OpensWithPrompt",
      desktopOnly: false,
      viewBox: "0 0 24 24",
      evenOdd: true,
      url: (q) => `https://www.perplexity.ai/search?q=${encodeURIComponent(q)}`,
      paths: ["M19.785 0v7.272H22.5V17.62h-2.935V24l-7.037-6.194v6.145h-1.091v-6.152L4.392 24v-6.465H1.5V7.188h2.884V0l7.053 6.494V.19h1.09v6.49L19.786 0zm-7.257 9.044v7.319l5.946 5.234V14.44l-5.946-5.397zm-1.099-.08l-5.946 5.398v7.235l5.946-5.234V8.965zm8.136 7.58h1.844V8.349H13.46l6.105 5.54v2.655zm-8.982-8.28H2.59v8.195h1.8v-2.576l6.192-5.62zM5.475 2.476v4.71h5.115l-5.115-4.71zm13.219 0l-5.115 4.71h5.115v-4.71z"],
    },
    {
      id: "Cursor",
      name: "Cursor",
      kind: "OpensWithPrompt",
      desktopOnly: true,
      viewBox: "0 0 24 24",
      evenOdd: true,
      url: (q) => `https://cursor.com/link/prompt?text=${encodeURIComponent(q)}`,
      paths: ["M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z"],
    },
    {
      id: "OpenClaw",
      name: "OpenClaw",
      kind: "OpensInstalledApp",
      desktopOnly: false,
      viewBox: "0 0 24 24",
      evenOdd: true,
      url: (q) => `openclaw://agent?message=${encodeURIComponent(q)}`,
      paths: ["M9.046 7.104a.527.527 0 110 1.055.527.527 0 010-1.055z", "M15.376 7.104a.528.528 0 110 1.056.528.528 0 010-1.056z", "M16.877 1.912c.58-.27 1.14-.323 1.616-.037a.317.317 0 01-.326.542c-.227-.136-.547-.153-1.022.068-.352.165-.765.45-1.234.866 2.683 1.17 4.4 3.5 5.148 5.921a6.421 6.421 0 00-.704.184c-.578.016-1.174.204-1.502.735-.338.55-.268 1.276.072 2.069l.005.012.007.014c.523 1.045 1.318 1.91 2.2 2.284-.912 3.274-3.44 6.144-5.972 6.988v2.109h-2.11v-2.11c-1.043.417-2.086.01-2.11 0v2.11h-2.11v-2.11c-2.531-.843-5.061-3.713-5.973-6.987.882-.373 1.678-1.238 2.2-2.284l.007-.014.006-.012c.34-.793.41-1.518.071-2.069-.327-.531-.923-.719-1.503-.735a6.409 6.409 0 00-.704-.183c.749-2.421 2.466-4.751 5.149-5.922-.47-.416-.88-.701-1.234-.866-.474-.221-.794-.204-1.021-.068a.318.318 0 01-.435-.109.317.317 0 01.109-.433c.476-.286 1.036-.233 1.615.037.49.229 1.031.628 1.621 1.182A9.924 9.924 0 0112 2.568c1.199 0 2.284.19 3.256.526.59-.554 1.13-.953 1.62-1.182zM8.835 6.577a1.266 1.266 0 100 2.532 1.266 1.266 0 000-2.532zm6.33 0a1.267 1.267 0 100 2.533 1.267 1.267 0 000-2.533z", "M.395 13.118c-.966-1.932-.163-3.863 2.41-3.365v-.001l.05.01c.084.018.17.038.26.06.033.009.067.017.1.027.084.022.168.048.255.076l.09.027c.528 0 .95.158 1.16.501.212.343.212.87-.105 1.61-.085.17-.178.333-.276.489l-.01.017a4.967 4.967 0 01-.62.791l-.019.02c-1.092 1.117-2.496 1.336-3.295-.262z", "M21.193 9.753c2.574-.5 3.378 1.433 2.411 3.365-.58 1.159-1.476 1.361-2.342.96l-.011-.005a2.419 2.419 0 01-.114-.056l-.019-.01a2.751 2.751 0 01-.115-.067l-.023-.014c-.035-.022-.071-.044-.106-.068l-.05-.035c-.55-.388-1.062-1.007-1.44-1.76-.276-.647-.311-1.132-.174-1.472.176-.439.636-.639 1.23-.639.032-.011.066-.02.099-.03.08-.026.16-.05.238-.072l.117-.03a5.502 5.502 0 01.3-.067z"],
    },
    {
      id: "Hermes",
      name: "Hermes",
      kind: "OpensInstalledApp",
      desktopOnly: false,
      viewBox: "0 0 24 24",
      evenOdd: true,
      url: (_q, skill) => `hermes://skill/install?identifier=${encodeURIComponent(skill)}`,
      paths: ["M12 2L4 7v10l8 5 8-5V7l-8-5zm0 2.3L17.8 8 12 11.7 6.2 8 12 4.3zM6 9.8l5 3.2v6.2l-5-3.1V9.8zm7 9.4V13l5-3.2v6.3l-5 3.1z"],
    },
  ];

  // Exact BrandMark SVG from packages/ui/src/components/BrandMark.tsx
  function brandMarkSvg(logo, size) {
    const px = size || 32;
    let body = "";
    if (logo === "GraphMark") {
      body = `
        <rect width="64" height="64" rx="15" class="fill-primary"/>
        <path d="M12 44L24 22L38 34L52 14M38 34L46 52" fill="none" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" class="stroke-primary-foreground"/>
        <g class="fill-primary-foreground">
          <circle cx="12" cy="44" r="5"/>
          <circle cx="24" cy="22" r="6"/>
          <circle cx="38" cy="34" r="7"/>
          <circle cx="52" cy="14" r="5"/>
          <circle cx="46" cy="52" r="5"/>
        </g>`;
    } else if (logo === "HeartMark") {
      body = `
        <rect width="64" height="64" rx="15" class="fill-primary"/>
        <g class="fill-primary-foreground">
          <path d="M32 46C12 32 10 20 19 14c6-4 11 0 13 4 2-4 7-8 13-4 9 6 7 18-13 32Z"/>
          <rect x="21" y="34" width="5" height="16" rx="2.5"/>
          <rect x="38" y="34" width="5" height="12" rx="2.5"/>
          <circle cx="23.5" cy="56" r="2.5"/>
        </g>`;
    } else if (logo === "NecktieMark") {
      body = `
        <rect width="64" height="64" rx="15" class="fill-primary"/>
        <g class="fill-primary-foreground">
          <path d="M26 8h12l-3 9h-6Z"/>
          <path d="M28.5 19h7l6 26-9.5 12L22.5 45Z"/>
        </g>`;
    } else {
      body = `
        <rect width="64" height="64" rx="15" class="fill-background"/>
        <circle cx="24" cy="32" r="15" class="fill-primary"/>
        <circle cx="40" cy="32" r="15" class="fill-foreground"/>
        <path d="M32 19.3a15 15 0 0 1 0 25.4 15 15 0 0 1 0-25.4Z" class="fill-background"/>`;
    }
    return `<svg viewBox="0 0 64 64" width="${px}" height="${px}" aria-hidden="true">${body}</svg>`;
  }

  function agentLogoSvg(agent) {
    const rule = agent.evenOdd ? ' fill-rule="evenodd" clip-rule="evenodd"' : "";
    const ps = agent.paths.map((d) => `<path d="${d}"/>`).join("");
    return `<svg viewBox="${agent.viewBox}" width="20" height="20" fill="currentColor"${rule} aria-hidden="true">${ps}</svg>`;
  }

  function imessageSvg() {
    return `<svg viewBox="0 0 24 24" width="24" height="24" fill="currentColor" aria-hidden="true"><path d="M5.285 0A5.273 5.273 0 0 0 0 5.285v13.43A5.273 5.273 0 0 0 5.285 24h13.43A5.273 5.273 0 0 0 24 18.715V5.285A5.273 5.273 0 0 0 18.715 0ZM12 4.154a8.809 7.337 0 0 1 8.809 7.338A8.809 7.337 0 0 1 12 18.828a8.809 7.337 0 0 1-2.492-.303A8.656 8.656 0 0 1 5.93 19.93a9.929 9.929 0 0 0 1.54-2.155 8.809 7.337 0 0 1-4.279-6.283A8.809 7.337 0 0 1 12 4.154"/></svg>`;
  }

  // Exact StatusMark shapes from @thenetwork/ui (circle=ok, triangle=warn, square=destructive, diamond=primary, ring=neutral)
  function statusMarkSvg(tone) {
    if (tone === "ok") return '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.5" fill="currentColor"/></svg>';
    if (tone === "warn") return '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1.5L11 10.5H1L6 1.5Z" fill="currentColor"/></svg>';
    if (tone === "destructive") return '<svg viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="2" width="8" height="8" rx="1" fill="currentColor"/></svg>';
    if (tone === "primary") return '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1L11 6L6 11L1 6L6 1Z" fill="currentColor"/></svg>';
    return '<svg viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4" fill="none" stroke="currentColor" stroke-width="1.75"/></svg>';
  }

  function statusMarkHtml(tone, label) {
    const t = tone || "neutral";
    const text = label ? `<span>${escapeHtml(label)}</span>` : "";
    return `<span class="status-mark tone-${t}">${statusMarkSvg(t)}${text}</span>`;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function setBrand(brandId) {
    const id = Object.hasOwn(BRANDS, brandId) ? brandId : "network";
    document.documentElement.setAttribute("data-brand", id);
    return BRANDS[id];
  }

  function setTheme(theme) {
    document.documentElement.classList.remove("light", "dark");
    if (theme === "light" || theme === "dark") {
      document.documentElement.classList.add(theme);
    }
  }

  function parseHashParams() {
    const raw = (global.location.hash || "").replace(/^#/, "");
    const out = Object.create(null);
    for (const part of raw.split("&")) {
      if (!part) continue;
      const params = new URLSearchParams(part.includes("=") ? part : "view=" + part);
      for (const [name, value] of params) out[name] = value;
    }
    if (!Object.hasOwn(BRANDS, out.brand)) delete out.brand;
    return out;
  }

  // Exact lane display order by brand (packages/ui/src/components/LanePicker.tsx)
  const LANE_ORDER_BY_APP = {
    peon: ["Business", "Friendship", "Dating"],
    slop: ["Dating", "Friendship", "Business"],
    friends: ["Friendship", "Dating", "Business"],
    network: ["Friendship", "Dating", "Business"],
  };

  const minJoinAge = 13;
  const adultAge = 18;
  const excludedAreas = new Set([
    "242", "246", "264", "268", "284", "345", "441", "473", "649", "658", "664", "721", "758", "767", "784", "809", "829", "849", "868", "869", "876",
    "500", "521", "522", "523", "524", "525", "526", "527", "528", "529", "532", "533", "535", "538", "542", "543", "544", "545", "546", "547", "549",
    "550", "552", "553", "554", "556", "566", "569", "577", "578", "588", "589", "600", "622", "700", "710", "800", "833", "844", "855", "866", "877", "888", "900",
  ]);

  function validInvitationToken(value) {
    return /^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/.test(value);
  }

  function phoneDigits(raw) {
    if (raw.length > 40 || /[^0-9+().\-\s]/.test(raw)) return "";
    const digits = raw.replace(/\D/g, "");
    if (raw.trim().startsWith("+") && !digits.startsWith("1")) return "";
    const number = digits.replace(/^1/, "");
    if (!/^[2-9]\d{2}[2-9]\d{6}$/.test(number)) return "";
    if (excludedAreas.has(number.slice(0, 3)) || /^(?:.11|.9.|37.|96.|....11)/.test(number)) return "";
    return number;
  }

  function maskPhone(raw) {
    return "+1 •••-•••-" + phoneDigits(raw).slice(-4);
  }

  // Calendar date in UTC-12 (spec/authorizationPages.md signupClockDay)
  function signupClockDay(ms) {
    const t = new Date((typeof ms === "number" ? ms : Date.now()) - 43200000);
    return { year: t.getUTCFullYear(), month: t.getUTCMonth() + 1, day: t.getUTCDate() };
  }

  function ageFromBirthdate(yyyyMmDd, nowMs) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(yyyyMmDd || "").trim())) return null;
    const [y, m, d] = yyyyMmDd.trim().split("-").map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    const today = signupClockDay(nowMs);
    if (y > today.year || (y === today.year && (m > today.month || (m === today.month && d > today.day)))) return null;
    let age = today.year - y;
    const dm = today.month - m;
    if (dm < 0 || (dm === 0 && today.day < d)) age -= 1;
    if (age < 0 || age > 120) return null;
    return age;
  }

  function consentTextFor(brand) {
    return `I agree to receive recurring text messages from ${brand.consentSender} at this number: ${brand.consentWhat}. Message frequency varies. Message and data rates may apply. Reply STOP to stop and HELP for help. Consent is not a condition of any purchase.`;
  }

  // Shared floating Prototype Dock (surfaces nav + brand + light/dark + page-specific controls)
  const PROTOTYPE_PAGES = [
    { href: "index.html", id: "sites", label: "Public Sites" },
    { href: "join.html", id: "join", label: "Join & One-Step" },
    { href: "auth.html", id: "auth", label: "OAuth & Assistants" },
    { href: "observatory.html", id: "observatory", label: "Observatory" },
    { href: "marketing.html", id: "marketing", label: "Growth Command" },
    { href: "corporation.html", id: "corporation", label: "Autonomous Corp" },
  ];

  function mountProtoDock(opts) {
    const dock = document.createElement("aside");
    dock.className = "proto-dock";
    dock.setAttribute("aria-label", "Prototype controls");
    dock.setAttribute("data-proto-id", "proto-dock");

    let open = Boolean(opts.startOpen);
    let theme = opts.initialTheme || "light";
    setTheme(theme);

    const panel = document.createElement("div");
    panel.className = "proto-panel";
    panel.hidden = !open;

    const fab = document.createElement("button");
    fab.type = "button";
    fab.className = "proto-fab";
    fab.setAttribute("data-proto-id", "proto-dock-toggle");
    fab.setAttribute("aria-expanded", String(open));
    panel.id = "prototype-controls";
    fab.setAttribute("aria-controls", panel.id);
    fab.innerHTML = `<span class="tone-primary">${statusMarkSvg("primary")}</span><span>Prototype</span>`;

    function setOpen(next) {
      open = next;
      panel.hidden = !open;
      fab.setAttribute("aria-expanded", String(open));
      if (open) {
        renderDock();
        panel.querySelector("[data-close-dock]").focus();
      } else fab.focus();
    }

    function renderDock() {
      const focused = panel.contains(document.activeElement) ? document.activeElement : null;
      const currentBrand = document.documentElement.getAttribute("data-brand") || "network";
      const navLinks = PROTOTYPE_PAGES.map(
        (p) => `<a class="proto-pill${p.id === opts.pageId ? " active" : ""}" href="${p.href}" data-proto-id="nav-${p.id}">${p.label}</a>`
      ).join("");

      const brandRow = (typeof opts.showBrand === "function" ? opts.showBrand() : opts.showBrand !== false)
        ? `<div class="proto-group">
            <div class="proto-group-label">Brand (data-brand)</div>
            <div class="proto-pills">
              ${Object.values(BRANDS).map((b) =>
                `<button type="button" class="proto-pill${currentBrand === b.id ? " active" : ""}" data-set-brand="${b.id}" data-proto-id="brand-${b.id}">${b.domain}</button>`
              ).join("")}
            </div>
          </div>`
        : "";

      const themeRow = `<div class="proto-group">
        <div class="proto-group-label">Theme</div>
        <div class="proto-pills">
          ${["light", "dark"].map((t) =>
            `<button type="button" class="proto-pill${theme === t ? " active" : ""}" data-set-theme="${t}" data-proto-id="theme-${t}">${t === "light" ? "Light" : "Dark"}</button>`
          ).join("")}
        </div>
      </div>`;

      const extraHtml = typeof opts.renderExtra === "function" ? opts.renderExtra() : "";

      panel.innerHTML = `
        <div class="proto-panel-head">
          <span class="proto-panel-title">The Network · Prototype</span>
          <button type="button" class="proto-pill" data-close-dock>Close</button>
        </div>
        <div class="proto-group">
          <div class="proto-group-label">Surface</div>
          <div class="proto-pills">${navLinks}</div>
        </div>
        ${brandRow}
        ${themeRow}
        ${extraHtml}
      `;

      const close = panel.querySelector("[data-close-dock]");
      close.addEventListener("click", () => setOpen(false));

      panel.querySelectorAll("[data-set-brand]").forEach((btn) => {
        btn.addEventListener("click", () => {
          const b = setBrand(btn.getAttribute("data-set-brand"));
          if (typeof opts.onBrandChange === "function") opts.onBrandChange(b);
          renderDock();
        });
      });

      panel.querySelectorAll("[data-set-theme]").forEach((btn) => {
        btn.addEventListener("click", () => {
          theme = btn.getAttribute("data-set-theme");
          setTheme(theme);
          if (typeof opts.onThemeChange === "function") opts.onThemeChange(theme);
          renderDock();
        });
      });

      if (typeof opts.bindExtra === "function") {
        opts.bindExtra(panel, renderDock);
      }
      if (focused) {
        const replacement = Array.from(panel.querySelectorAll("button, a, select, input")).find((node) =>
          node.tagName === focused.tagName && node.textContent === focused.textContent &&
          node.dataset.protoId === focused.dataset.protoId);
        (replacement || close).focus();
      }
    }

    fab.addEventListener("click", () => setOpen(!open));
    document.addEventListener("keydown", (event) => {
      if (!open || event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    }, true);

    renderDock();
    dock.appendChild(panel);
    dock.appendChild(fab);
    document.body.appendChild(dock);
    return { refresh: renderDock };
  }

  const TAG_CATALOG = [
    { id: "interest:hiking", facet: "interest", label: "Hiking", teenAllowed: true, allAgesSafe: true },
    { id: "interest:bouldering", facet: "interest", label: "Bouldering", teenAllowed: true, allAgesSafe: true },
    { id: "interest:running", facet: "interest", label: "Running", teenAllowed: true, allAgesSafe: true },
    { id: "interest:film", facet: "interest", label: "Film and cinema", teenAllowed: true, allAgesSafe: true },
    { id: "interest:ceramics", facet: "interest", label: "Ceramics", teenAllowed: true, allAgesSafe: true },
    { id: "interest:board_games", facet: "interest", label: "Board games", teenAllowed: true, allAgesSafe: true },
    { id: "interest:books", facet: "interest", label: "Reading books", teenAllowed: true, allAgesSafe: true },
    { id: "interest:live_music", facet: "interest", label: "Live music", teenAllowed: true, allAgesSafe: true },
    { id: "interest:cooking", facet: "interest", label: "Cooking", teenAllowed: true, allAgesSafe: true },
    { id: "interest:coffee", facet: "interest", label: "Specialty coffee", teenAllowed: true, allAgesSafe: true },
    { id: "interest:indie_games", facet: "interest", label: "Indie games", teenAllowed: true, allAgesSafe: true },
    { id: "interest:volunteering", facet: "interest", label: "Volunteering", teenAllowed: true, allAgesSafe: true },
    { id: "skill:software_eng", facet: "skill", label: "Software engineering", teenAllowed: true, allAgesSafe: true },
    { id: "skill:design", facet: "skill", label: "Product design", teenAllowed: true, allAgesSafe: true },
    { id: "interest:startups", facet: "interest", label: "Startups", teenAllowed: false, allAgesSafe: true },
    { id: "skill:gtm_operator", facet: "skill", label: "Go-to-market", teenAllowed: false, allAgesSafe: true },
    { id: "skill:fundraising", facet: "skill", label: "Fundraising", teenAllowed: false, allAgesSafe: true },
    { id: "interest:backcountry_travel", facet: "interest", label: "Backcountry travel", teenAllowed: false, allAgesSafe: false },
  ];

  const TAG_BY_ID = Object.fromEntries(TAG_CATALOG.map((t) => [t.id, t]));

  function tagsForAge(age) {
    const isAdult = typeof age === "number" && age >= adultAge;
    return TAG_CATALOG.filter((t) => !t.sensitive && !t.adultSubstance && (isAdult || (t.teenAllowed && t.allAgesSafe)));
  }

  function simulationTimer(advance) {
    let timer;
    let seconds = 0;
    let speed = 0;
    function sync() {
      clearInterval(timer);
      if (!speed || document.hidden) return;
      timer = setInterval(() => {
        seconds += speed;
        if (seconds < 60) return;
        const minutes = Math.floor(seconds / 60);
        seconds %= 60;
        advance(minutes);
      }, 1000);
    }
    document.addEventListener("visibilitychange", sync);
    return (playing, multiplier) => {
      const next = playing ? (multiplier === "Turbo" ? 3600 : parseInt(multiplier, 10)) : 0;
      if (next === speed) return;
      speed = next;
      if (!playing) seconds = 0;
      sync();
    };
  }

  const scrollRegions = new ResizeObserver((entries) => {
    for (const { target } of entries) {
      if (target.scrollWidth > target.clientWidth || target.scrollHeight > target.clientHeight) target.tabIndex = 0;
      else target.removeAttribute("tabindex");
    }
  });

  function bindConsoleControls(focused) {
    scrollRegions.disconnect();
    document.querySelectorAll(".table-wrap, .chat-box, .tui-log").forEach((region) => scrollRegions.observe(region));
    for (const button of document.querySelectorAll("button.segment, button.tui-row")) {
      button.setAttribute("aria-pressed", String(button.matches(".active, .selected")));
    }
    if (!focused?.matches("button.segment, button.tui-row, button[data-tab]")) return;
    const key = focused.getAttributeNames().find((name) => name.startsWith("data-"));
    if (!key) return;
    const value = focused.getAttribute(key);
    const next = Array.from(document.querySelectorAll("button[" + key + "]")).find((button) => button.getAttribute(key) === value);
    next?.focus();
  }

  global.NetworkProto = {
    bindConsoleControls,
    simulationTimer,
    BRANDS,
    AGENTS,
    LANE_ORDER_BY_APP,
    minJoinAge,
    adultAge,
    validInvitationToken,
    phoneDigits,
    maskPhone,
    TAG_CATALOG,
    TAG_BY_ID,
    tagsForAge,
    brandMarkSvg,
    agentLogoSvg,
    imessageSvg,
    statusMarkSvg,
    statusMarkHtml,
    escapeHtml,
    setBrand,
    setTheme,
    parseHashParams,
    signupClockDay,
    ageFromBirthdate,
    consentTextFor,
    mountProtoDock,
  };
})(window);
