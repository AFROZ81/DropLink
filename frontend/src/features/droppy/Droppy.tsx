import { useId } from "react";
import "./droppy.css";
import { droppyPresentations, type DroppyAccessory, type DroppyPreset } from "./droppyPresentation";

export interface DroppyProps {
  readonly preset?: DroppyPreset;
  readonly accessibility?: { readonly mode: "decorative" } | { readonly mode: "meaningful"; readonly label: string };
  readonly className?: string;
  readonly replayKey?: number;
  readonly width?: number;
}

export function Droppy({ preset = "neutral", accessibility = { mode: "decorative" }, className = "", replayKey = 0, width }: DroppyProps) {
  const id = `droppy-${useId().replaceAll(":", "")}`;
  const presentation = droppyPresentations[preset];
  const titleId = `${id}-title`;
  const meaningful = accessibility.mode === "meaningful";

  return (
    <svg
      className={`droppy-art ${className}`.trim()}
      style={width === undefined ? undefined : { width }}
      data-preset={preset}
      data-expression={presentation.expression}
      data-pose={presentation.pose}
      data-motion={presentation.motion}
      data-replay-key={replayKey}
      viewBox="0 0 400 460"
      preserveAspectRatio="xMidYMid meet"
      xmlns="http://www.w3.org/2000/svg"
      role={meaningful ? "img" : undefined}
      aria-labelledby={meaningful ? titleId : undefined}
      aria-hidden={meaningful ? undefined : true}
      focusable="false"
    >
      {meaningful && <title id={titleId}>{accessibility.label}</title>}
      <defs>
        <linearGradient id={`${id}-helmet`} x1=".15" y1=".08" x2=".82" y2=".94">
          <stop stopColor="var(--droppy-shell-light, #fff)" />
          <stop offset=".38" stopColor="var(--droppy-shell-mid, #eee9ff)" />
          <stop offset=".78" stopColor="var(--droppy-shell-shadow, #c7b9f2)" />
          <stop offset="1" stopColor="var(--droppy-shell-deep, #9b8bd5)" />
        </linearGradient>
        <linearGradient id={`${id}-helmet-edge`} x1="0" y1="0" x2=".15" y2="1">
          <stop stopColor="#fff" /><stop offset=".3" stopColor="#e6e0fa" /><stop offset=".68" stopColor="#aa9bdd" /><stop offset="1" stopColor="#71619f" />
        </linearGradient>
        <linearGradient id={`${id}-panel`} x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#fff" /><stop offset=".48" stopColor="#e6e0fa" /><stop offset="1" stopColor="#b6a9e7" />
        </linearGradient>
        <linearGradient id={`${id}-visor`} x1=".12" y1="0" x2=".88" y2="1">
          <stop stopColor="#3b3c5d" /><stop offset=".28" stopColor="#24253f" /><stop offset="1" stopColor="#101223" />
        </linearGradient>
        <linearGradient id={`${id}-glass`} x1="0" y1="0" x2=".75" y2="1">
          <stop stopColor="#fff" stopOpacity=".3" /><stop offset=".58" stopColor="#a7b7ff" stopOpacity=".07" /><stop offset="1" stopColor="#59e2ef" stopOpacity=".02" />
        </linearGradient>
        <linearGradient id={`${id}-scarf`} x1=".1" y1="0" x2=".92" y2="1">
          <stop stopColor="#c4adff" /><stop offset=".34" stopColor="#9879f3" /><stop offset=".78" stopColor="#7657db" /><stop offset="1" stopColor="#513da9" />
        </linearGradient>
        <linearGradient id={`${id}-scarf-fold`} x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#d8caff" /><stop offset="1" stopColor="#8b6be5" />
        </linearGradient>
        <linearGradient id={`${id}-cyan`} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="#b9fbff" /><stop offset=".35" stopColor="#54e5f2" /><stop offset="1" stopColor="#13aebf" />
        </linearGradient>
        <linearGradient id={`${id}-parcel`} x1=".1" y1="0" x2=".9" y2="1">
          <stop stopColor="#ffedb0" /><stop offset=".5" stopColor="#f1c469" /><stop offset="1" stopColor="#ce8930" />
        </linearGradient>
        <linearGradient id={`${id}-exhaust`} x1="0" y1="0" x2="0" y2="1">
          <stop stopColor="#b4ffff" /><stop offset=".42" stopColor="#43dbe7" /><stop offset="1" stopColor="#48b7d2" stopOpacity=".12" />
        </linearGradient>
        <linearGradient id={`${id}-antenna-stem`} x1=".12" y1="0" x2=".9" y2="1">
          <stop stopColor="#dccaff" /><stop offset=".2" stopColor="#a46df0" /><stop offset=".58" stopColor="#6336a8" /><stop offset=".82" stopColor="#311b5c" /><stop offset="1" stopColor="#9b69eb" />
        </linearGradient>
        <linearGradient id={`${id}-ear-housing`} x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#d09aff" /><stop offset=".22" stopColor="#8e42df" /><stop offset=".62" stopColor="#58228d" /><stop offset=".86" stopColor="#321754" /><stop offset="1" stopColor="#bb7aff" />
        </linearGradient>
        <linearGradient id={`${id}-ear-shell`} x1="0" y1="0" x2=".8" y2="1">
          <stop stopColor="#fff" /><stop offset=".44" stopColor="#e9e4fb" /><stop offset=".82" stopColor="#b5a9dc" /><stop offset="1" stopColor="#76649f" />
        </linearGradient>
        <linearGradient id={`${id}-ear-lens`} x1="0" y1="0" x2="1" y2="0">
          <stop stopColor="#06aec1" /><stop offset=".25" stopColor="#8dffff" /><stop offset=".5" stopColor="#13d9eb" /><stop offset=".8" stopColor="#008ba5" /><stop offset="1" stopColor="#91ffff" />
        </linearGradient>
        <linearGradient id={`${id}-link-purple`} x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#d6b4ff" /><stop offset=".26" stopColor="#9a56f2" /><stop offset=".72" stopColor="#6334c7" /><stop offset="1" stopColor="#45258d" />
        </linearGradient>
        <linearGradient id={`${id}-link-teal`} x1="0" y1="0" x2="1" y2="1">
          <stop stopColor="#bffff8" /><stop offset=".27" stopColor="#48ded2" /><stop offset=".7" stopColor="#10afa9" /><stop offset="1" stopColor="#087a82" />
        </linearGradient>
        <radialGradient id={`${id}-orb`} cx=".34" cy=".25" r=".8">
          <stop stopColor="#f0ffff" /><stop offset=".16" stopColor="#aaffff" /><stop offset=".45" stopColor="#4bedf4" /><stop offset=".8" stopColor="#08bfd7" /><stop offset="1" stopColor="#087d9e" />
        </radialGradient>
        <radialGradient id={`${id}-energy`} cx=".5" cy="0" r="1">
          <stop stopColor="#d7ffff" stopOpacity=".92" /><stop offset=".35" stopColor="#54f6ff" stopOpacity=".68" /><stop offset="1" stopColor="#28d9ed" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}-shell-glint`} cx=".25" cy=".13" r=".9">
          <stop stopColor="#fff" stopOpacity=".82" /><stop offset="1" stopColor="#fff" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}-eye`} cx=".34" cy=".2" r=".86">
          <stop stopColor="#ecffff" /><stop offset=".28" stopColor="#76f5fa" /><stop offset="1" stopColor="#20b9d0" />
        </radialGradient>
        <clipPath id={`${id}-visor-clip`}>
          <path d="M119 119 C122 103 137 94 157 91 Q200 82 243 91 C263 94 278 103 281 119 L279 184 C277 200 266 209 249 212 Q200 221 151 212 C134 209 123 200 121 184Z" />
        </clipPath>
      </defs>

      <g className="droppy-character" key={`${preset}-${replayKey}`}>
        <ellipse className="droppy-ground-shadow" cx="200" cy="450" rx="77" ry="7" fill="#6147a2" opacity=".2" />
        <g className="droppy-thruster" aria-hidden="true">
          <ellipse cx="200" cy="432" rx="58" ry="8" fill="none" stroke="#52f2ff" strokeWidth="2.5" opacity=".92" />
          <ellipse cx="200" cy="444" rx="33" ry="5" fill="none" stroke="#75fbff" strokeWidth="2" opacity=".76" />
          <ellipse cx="200" cy="453" rx="12" ry="2.5" fill="none" stroke="#a8ffff" strokeWidth="1.5" opacity=".7" />
          <path d="M185 401 Q200 396 215 401 L207 432 Q200 437 193 432Z" fill={`url(#${id}-energy)`} />
          <path d="M154 382 C158 371 176 364 200 364 C224 364 242 371 246 382 L239 405 Q200 421 161 405Z" fill="#30254b" />
          <path d="M158 380 C165 370 181 366 200 366 C219 366 235 370 242 380 L237 397 Q200 409 163 397Z" fill={`url(#${id}-helmet-edge)`} stroke="#b5a4eb" strokeWidth="2" />
          <path d="M165 379 Q200 390 235 379 L232 390 Q200 400 168 390Z" fill="#24243e" />
          <path d="M168 383 Q200 393 232 383" fill="none" stroke="#57f2f6" strokeWidth="5" strokeLinecap="round" />
          <path d="M179 396 C183 388 190 385 200 385 C210 385 217 388 221 396 L216 413 Q200 421 184 413Z" fill="#332955" />
          <path d="M185 397 Q200 403 215 397 L210 416 Q200 421 190 416Z" fill={`url(#${id}-exhaust)`} />
          <path d="M184 402 Q200 408 216 402" fill="none" stroke="#d5ffff" strokeWidth="2.5" strokeLinecap="round" />
        </g>

        <g className="droppy-scarf-tail">
          <path d="M233 249 C260 244 280 254 302 269 C326 286 349 278 369 263 C378 257 385 263 379 274 C366 297 344 308 319 303 C293 298 278 279 255 278 L233 278Z" fill="#4d328f" />
          <path d="M231 247 C258 240 281 250 304 265 C326 280 348 274 367 259 C376 253 382 258 377 268 C365 288 344 299 321 294 C294 289 277 271 253 270 L232 270Z" fill={`url(#${id}-scarf)`} />
          <path d="M256 249 C274 250 291 260 307 271 C328 285 350 279 370 264" fill="none" stroke="#e6d8ff" strokeOpacity=".86" strokeWidth="4" strokeLinecap="round" />
          <path d="M273 268 C292 269 306 284 325 287 C344 290 359 283 369 273" fill="none" stroke="#5438a4" strokeOpacity=".7" strokeWidth="4" strokeLinecap="round" />
          <path d="M365 261 Q378 255 379 264 Q379 270 370 276" fill="none" stroke="#f0e6ff" strokeWidth="3" strokeLinecap="round" />
        </g>

        <g className="droppy-body">
          <path d="M155 264 C135 269 124 282 120 305 L116 347 C114 369 125 388 146 396 Q200 414 254 396 C275 388 286 369 284 347 L280 305 C276 282 265 269 245 264Z" fill="#8f82c8" />
          <path d="M155 263 C135 268 126 282 123 304 L119 346 C117 367 128 383 148 391 Q200 408 252 391 C272 383 283 367 281 346 L277 304 C274 282 265 268 245 263 C220 255 180 255 155 263Z" fill={`url(#${id}-helmet)`} />
          <path d="M135 293 Q145 280 162 278 L164 297 Q151 300 143 313 L137 352 Q132 366 141 378 Q126 371 125 352 L129 311Z" fill="#c4b8ec" opacity=".76" />
          <path d="M264 292 Q275 305 275 322 L278 349 Q279 368 264 379 Q273 358 266 341Z" fill="#a293d7" opacity=".75" />
          <path d="M141 293 Q200 271 259 293" fill="none" stroke="#fff" strokeOpacity=".94" strokeWidth="5" strokeLinecap="round" />
          <path d="M131 368 Q200 392 269 368" fill="none" stroke="#8475ba" strokeOpacity=".58" strokeWidth="3" />
          <path d="M151 383 Q200 399 249 383" fill="none" stroke="#fff" strokeOpacity=".76" strokeWidth="3" strokeLinecap="round" />
          <path d="M148 304 Q200 289 252 304 L248 359 Q200 379 152 359Z" fill="#dad3f4" />
          <path d="M155 308 Q200 296 245 308 L242 354 Q200 370 158 354Z" fill={`url(#${id}-panel)`} />
          <path d="M164 312 Q200 302 236 312" fill="none" stroke="#fff" strokeOpacity=".9" strokeWidth="3" strokeLinecap="round" />
          <g className="droppy-emblem">
            <g transform="rotate(-28 190 332)">
              <path d="M164 330 C164 321 171 314 180 314 H199 C208 314 215 321 215 330 C215 339 208 346 199 346 H180 C171 346 164 339 164 330Z M177 330 C177 334 180 337 184 337 H196 C200 337 202 334 202 330 C202 326 200 323 196 323 H184 C180 323 177 326 177 330Z" fill={`url(#${id}-link-purple)`} fillRule="evenodd" stroke="#6541bd" strokeWidth="1.5" />
              <path d="M178 318 Q184 315 191 315" fill="none" stroke="#f1ddff" strokeWidth="2.5" strokeLinecap="round" />
            </g>
            <g transform="rotate(-28 211 337)">
              <path d="M184 337 C184 328 191 321 200 321 H219 C228 321 235 328 235 337 C235 346 228 353 219 353 H200 C191 353 184 346 184 337Z M197 337 C197 341 200 344 204 344 H216 C220 344 222 341 222 337 C222 333 220 330 216 330 H204 C200 330 197 333 197 337Z" fill={`url(#${id}-link-teal)`} fillRule="evenodd" stroke="#159b9e" strokeWidth="1.5" />
              <path d="M199 325 Q205 322 212 322" fill="none" stroke="#e2fff8" strokeWidth="2.5" strokeLinecap="round" />
            </g>
          </g>
          <path d="M138 325v13m0 5v5m124-23v13m0 5v5" stroke="#9b8ccf" strokeWidth="3" strokeLinecap="round" />
          <circle cx="151" cy="316" r="2.5" fill="#fff" /><circle cx="249" cy="316" r="2.5" fill="#fff" />
        </g>

        {presentation.pose === "welcome" ? <WelcomeArms id={id} /> : <StandardArms id={id} />}

        <g className="droppy-scarf">
          <path d="M144 246 C157 253 172 257 184 259 L182 282 C164 280 148 274 136 265Z" fill="#6049bc" />
          <path d="M145 244 C176 257 225 257 256 244 L267 262 C238 283 164 286 133 263Z" fill={`url(#${id}-scarf)`} />
          <path d="M148 249 C178 265 224 265 254 249" fill="none" stroke="#e6ddff" strokeOpacity=".82" strokeWidth="4" strokeLinecap="round" />
          <path d="M159 268 Q172 276 187 278 M218 278 Q235 275 247 269" fill="none" stroke="#5942b2" strokeOpacity=".7" strokeWidth="3" strokeLinecap="round" />
          <path d="M249 254 Q263 253 270 264 Q271 272 263 279 L250 286 Q244 282 248 276 L255 268 Q247 264 249 254Z" fill={`url(#${id}-scarf-fold)`} />
          <path d="M255 259 Q262 263 262 268" fill="none" stroke="#f4efff" strokeWidth="2" strokeLinecap="round" />
        </g>

        <g className="droppy-head">
          <g className="droppy-antenna">
            <path d="M207 67 Q216 61 226 66 L239 76 Q243 81 238 88 L229 94 Q219 90 209 85Z" fill="#321c54" />
            <path d="M207 65 Q216 60 225 65 L238 74 Q241 78 237 84 L229 89 Q218 86 209 80Z" fill={`url(#${id}-antenna-stem)`} stroke="#52317e" strokeWidth="2" />
            <path d="M209 65 C215 55 212 48 205 42 C198 36 192 34 187 29" fill="none" stroke="#291743" strokeWidth="18" strokeLinecap="round" />
            <path d="M209 64 C215 54 211 47 204 41 C197 35 192 33 187 28" fill="none" stroke={`url(#${id}-antenna-stem)`} strokeWidth="13" strokeLinecap="round" />
            <path d="M211 62 C215 54 210 47 203 41 C197 36 192 34 189 31" fill="none" stroke="#e4caff" strokeOpacity=".9" strokeWidth="2.5" strokeLinecap="round" />
            <circle cx="184" cy="29" r="18" fill="#0889a4" opacity=".5" />
            <circle cx="184" cy="27" r="16.5" fill={`url(#${id}-orb)`} stroke="#8fffff" strokeWidth="1.5" />
            <ellipse cx="179" cy="20" rx="6.5" ry="4" fill="#fff" opacity=".74" transform="rotate(-28 179 20)" />
            <circle cx="191" cy="34" r="2.5" fill="#d4ffff" opacity=".8" />
          </g>

          <g className="droppy-ears-back"><EarBacking id={id} cx={105} cy={161} /><EarBacking id={id} cx={295} cy={161} /></g>

          <path d="M200 47 C165 43 129 52 111 75 C92 98 94 132 98 174 C101 215 118 244 148 259 C164 268 181 273 200 274 C219 273 236 268 252 259 C282 244 299 215 302 174 C306 132 308 98 289 75 C271 52 235 43 200 47Z" fill="#8a7bbd" />
          <path d="M200 45 C166 41 132 50 115 73 C98 95 99 130 103 172 C106 211 122 239 150 254 C165 263 182 268 200 269 C218 268 235 263 250 254 C278 239 294 211 297 172 C301 130 302 95 285 73 C268 50 234 41 200 45Z" fill={`url(#${id}-helmet)`} stroke="#a99bdb" strokeWidth="2" />
          <path d="M112 105 C113 77 134 59 164 53 C183 49 193 50 199 52 C172 57 153 70 143 89 C132 110 133 155 136 187 C139 217 153 242 175 258 C145 250 122 228 115 198 C109 173 108 136 112 105Z" fill={`url(#${id}-shell-glint)`} />
          <path d="M118 94 C128 66 157 54 184 53" fill="none" stroke="#fff" strokeOpacity=".96" strokeWidth="6" strokeLinecap="round" />
          <path d="M280 93 C289 117 287 160 284 183 C281 215 268 236 250 248" fill="none" stroke="#8e80c2" strokeOpacity=".55" strokeWidth="4" strokeLinecap="round" />
          <path d="M121 190 Q125 234 159 252 M279 190 Q275 234 241 252" fill="none" stroke="#fff" strokeOpacity=".5" strokeWidth="2" />
          <circle cx="121" cy="112" r="2.6" fill="#fff" /><circle cx="279" cy="112" r="2.6" fill="#fff" />

          <g className="droppy-helmet-crown">
            <path d="M149 65 C163 52 181 47 200 48 C221 47 239 52 253 64 L239 111 Q221 125 200 121 Q178 126 160 112Z" fill={`url(#${id}-helmet-edge)`} stroke="#b7a9df" strokeWidth="1.5" />
            <path d="M153 65 C169 54 183 51 199 52 C216 51 232 55 248 66 L235 106 Q219 116 200 114 Q181 117 164 106Z" fill={`url(#${id}-helmet)`} />
            <path d="M165 61 C177 55 190 54 200 55" fill="none" stroke="#fff" strokeWidth="4" strokeLinecap="round" />
            <path d="M161 108 Q181 120 199 117 M202 117 Q223 121 239 108" fill="none" stroke="#a594d0" strokeWidth="2" />
            <path d="M159 73 L141 88 M243 72 L260 87" fill="none" stroke="#604d89" strokeWidth="5" strokeLinecap="round" />
            <path d="M158 70 L142 84 M242 69 L257 83" fill="none" stroke="#e9e0ff" strokeWidth="2" strokeLinecap="round" />
          </g>
          <g className="droppy-ears-front"><EarFace id={id} cx={105} cy={161} /><EarFace id={id} cx={295} cy={161} /></g>

          <path d="M119 119 C122 103 137 94 157 91 Q200 82 243 91 C263 94 278 103 281 119 L279 184 C277 200 266 209 249 212 Q200 221 151 212 C134 209 123 200 121 184Z" fill="#101222" stroke={`url(#${id}-helmet-edge)`} strokeWidth="8" />
          <path d="M124 120 C129 107 141 101 158 98 Q200 90 242 98 C259 101 271 107 276 120 L274 181 C272 193 263 200 247 203 Q200 211 153 203 C137 200 128 193 126 181Z" fill={`url(#${id}-visor)`} />
          <g className="droppy-visor-reflections" clipPath={`url(#${id}-visor-clip)`}>
            <path d="M137 111 Q171 96 214 100" fill="none" stroke="#fff" strokeOpacity=".38" strokeWidth="5" strokeLinecap="round" />
            <path d="M136 118 Q164 106 189 107" fill="none" stroke="#b9ecff" strokeOpacity=".22" strokeWidth="2" strokeLinecap="round" />
            <path d="M128 184 Q200 205 272 184" fill="none" stroke="#52cadb" strokeOpacity=".22" strokeWidth="2" />
            <path d="M127 122 C130 111 141 105 155 103 Q200 96 245 103 C259 105 270 111 273 122 L271 178 Q270 192 246 197 Q200 205 154 197 Q130 192 129 178Z" fill={`url(#${id}-glass)`} />
          </g>

          <g className={`droppy-face droppy-face-${presentation.expression}`}>
            <g className="droppy-eye droppy-eye-left">
              {preset === "welcome" ? <>
                <path className="droppy-eye-smile-shadow" d="M151 154 C159 136 178 134 190 151" fill="none" stroke="#067e9c" strokeWidth="14" strokeLinecap="round" />
                <path className="droppy-eye-smile" d="M151 151 C160 136 178 135 190 150" fill="none" stroke={`url(#${id}-cyan)`} strokeWidth="10" strokeLinecap="round" />
                <path d="M158 145 Q169 136 180 142" fill="none" stroke="#e9ffff" strokeWidth="1.8" strokeLinecap="round" opacity=".82" />
              </> : <>
                <path d="M151 143 Q151 128 162 126 Q175 126 177 141 L176 155 Q174 166 164 167 Q153 166 151 155Z" fill="#0c2638" opacity=".62" transform="translate(0 2)" />
                <path d="M153 142 Q153 130 163 129 Q173 129 175 141 L174 153 Q172 162 164 163 Q155 162 153 153Z" fill={`url(#${id}-eye)`} />
                <path d="M157 137 Q163 132 169 136" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" />
                <circle cx="159" cy="148" r="2" fill="#fff" opacity=".92" />
              </>}
            </g>
            <g className="droppy-eye droppy-eye-right">
              {preset === "welcome" ? <>
                <path className="droppy-eye-smile-shadow" d="M211 151 C220 134 238 137 248 155" fill="none" stroke="#067e9c" strokeWidth="14" strokeLinecap="round" />
                <path className="droppy-eye-smile" d="M211 148 C220 134 238 137 248 152" fill="none" stroke={`url(#${id}-cyan)`} strokeWidth="10" strokeLinecap="round" />
                <path d="M220 141 Q231 135 240 143" fill="none" stroke="#e9ffff" strokeWidth="1.8" strokeLinecap="round" opacity=".82" />
              </> : <>
                <path d="M223 141 Q225 126 238 126 Q249 128 249 143 L247 155 Q245 166 235 167 Q225 166 223 155Z" fill="#0c2638" opacity=".62" transform="translate(0 2)" />
                <path d="M225 141 Q227 129 237 129 Q247 130 247 142 L245 153 Q243 162 235 163 Q227 162 225 153Z" fill={`url(#${id}-eye)`} />
                <path d="M229 136 Q235 132 241 136" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" />
                <circle cx="231" cy="148" r="2" fill="#fff" opacity=".92" />
              </>}
            </g>
            {preset === "welcome" ? <g className="droppy-smile-open">
              <path d="M184 176 Q200 168 216 176 Q213 192 201 196 Q188 193 184 176Z" fill="#23152f" stroke="#704982" strokeWidth="2" />
              <path d="M187 176 Q200 181 213 176 L210 182 Q199 184 190 181Z" fill="#fff1ff" />
              <path d="M191 184 Q201 186 211 183 Q210 193 201 195 Q193 193 191 184Z" fill="#ed5acb" />
              <path d="M196 187 Q201 189 205 187" fill="none" stroke="#ffb2ee" strokeWidth="1.5" strokeLinecap="round" />
            </g> : <path className="droppy-mouth" d={presentation.expression === "concerned" ? "M187 180 Q200 171 213 180" : presentation.expression === "neutral" || presentation.expression === "focused" ? "M191 182 Q200 183 209 182" : "M184 176 Q200 194 216 176"} fill="none" stroke="#77edf4" strokeWidth="4" strokeLinecap="round" />}
            {preset === "welcome" ? <>
              <path d="M143 176 L153 180 M247 180 L257 175" fill="none" stroke="#1ee2ed" strokeWidth="4" strokeLinecap="round" />
              <path d="M160 121 Q171 114 182 121 M220 126 Q231 119 242 128" fill="none" stroke="#4eeaf4" strokeWidth="3.5" strokeLinecap="round" />
            </> : <>
              <path d="M140 177 Q146 181 151 178 M249 178 Q254 181 260 177" fill="none" stroke="#a87fd1" strokeWidth="3" strokeLinecap="round" opacity=".8" />
              <path d="M148 116 Q158 111 168 113 M232 113 Q242 111 252 116" fill="none" stroke="#d8e6ff" strokeOpacity=".75" strokeWidth="3" strokeLinecap="round" />
            </>}
          </g>
        </g>

        {hasAccessory(presentation.accessories, "parcel") && <g className="droppy-accessory droppy-accessory-parcel"><Parcel id={id} /></g>}
        {hasAccessory(presentation.accessories, "clock") && <g className="droppy-accessory droppy-accessory-clock"><Clock /></g>}
        {hasAccessory(presentation.accessories, "file") && <g className="droppy-accessory droppy-accessory-file"><FileIcon /></g>}
        {hasAccessory(presentation.accessories, "message") && <g className="droppy-accessory droppy-accessory-message"><MessageIcon /></g>}
        {hasAccessory(presentation.accessories, "links") && <g className="droppy-accessory droppy-accessory-links"><LinkIcon /></g>}
        {hasAccessory(presentation.accessories, "check") && <g className="droppy-accessory droppy-accessory-check"><CheckIcon /></g>}
        {hasAccessory(presentation.accessories, "warning") && <g className="droppy-accessory droppy-accessory-warning"><WarningIcon /></g>}
        {hasAccessory(presentation.accessories, "celebration") && <g className="droppy-accessory droppy-accessory-celebration"><Celebration /></g>}
        <g className="droppy-motion-stars" fill="#ffd166">
          <path d="m78 92 3 8 8 3-8 3-3 8-3-8-8-3 8-3Z" />
          <path d="m316 207 2 6 6 2-6 2-2 6-2-6-6-2 6-2Z" fill="#63d9dc" />
        </g>
      </g>
    </svg>
  );
}

function Parcel({ id }: { readonly id: string }) {
  return <g transform="translate(285 303) rotate(8)"><path d="M0 12 27 0l29 12-28 15Z" fill={`url(#${id}-parcel)`} /><path d="M0 12v32l28 16V27Z" fill="#dfa23c" /><path d="M28 27 56 12v32L28 60Z" fill="#be792b" /><path d="m27 0 1 27m-28-15 28 15 28-15" fill="none" stroke="#fff1c4" strokeWidth="4" /><path d="M28 27v33" stroke="#ffe6a0" strokeWidth="4" /></g>;
}
function Clock() { return <g transform="translate(305 92)"><circle r="23" fill="#fbfaff" stroke="#8e7bc9" strokeWidth="4" /><circle r="17" fill="#e9e4fa" /><path className="droppy-clock-hands" d="M0-11v12l8 5" fill="none" stroke="#6552bd" strokeWidth="4" strokeLinecap="round" /><path d="M-7-28v-7m14 7v-7" stroke="#42cad7" strokeWidth="4" strokeLinecap="round" /></g>; }
function FileIcon() { return <g transform="translate(306 177) rotate(8)"><path d="M-14-22h19l12 12v31h-31Z" fill="#fff" stroke="#7b68d1" strokeWidth="3" strokeLinejoin="round" /><path d="M5-22v12h12m-23 8h15m-15 7h15m-15 7h10" fill="none" stroke="#9e90da" strokeWidth="3" strokeLinecap="round" /></g>; }
function MessageIcon() { return <g transform="translate(307 111)"><path d="M-25-17q0-9 10-9h31q10 0 10 9v17q0 9-10 9h-15l-12 11v-11h-4q-10 0-10-9Z" fill="#fff" stroke="#6e59d0" strokeWidth="3" /><circle cx="-10" cy="-8" r="2.5" fill="#49cbd7" /><circle cy="-8" r="2.5" fill="#49cbd7" /><circle cx="10" cy="-8" r="2.5" fill="#49cbd7" /></g>; }
function LinkIcon() { return <g className="droppy-link-orbit" transform="translate(323 249) rotate(-25)"><path d="M-23-5v-5q0-9 9-9h13v10h-11v7h11V8h-13q-9 0-9-9Zm24-5h13q9 0 9 9v5q0 9-9 9H1V3h11v-7H1Z" fill="#7f68dd" /><path d="M-5 0h10" stroke="#41c7c6" strokeWidth="5" strokeLinecap="round" /></g>; }
function CheckIcon() { return <g transform="translate(314 105)"><circle r="23" fill="#e1fbf3" stroke="#36b89c" strokeWidth="4" /><path d="m-10 0 7 7 14-16" fill="none" stroke="#168e78" strokeWidth="5" strokeLinecap="round" strokeLinejoin="round" /></g>; }
function WarningIcon() { return <g transform="translate(316 110)"><path d="M0-24 25 20h-50Z" fill="#fff2d5" stroke="#dc9e3a" strokeWidth="4" strokeLinejoin="round" /><path d="M0-9v13m0 8v1" stroke="#a76a22" strokeWidth="4" strokeLinecap="round" /></g>; }
function Celebration() { return <g className="droppy-confetti"><path d="m77 151 7-12 7 12Zm237-85 5-9 5 9Zm-31 150 7-12 7 12Z" fill="#64d4d7" /><circle cx="95" cy="202" r="4" fill="#ad92ff" /><circle cx="305" cy="143" r="4" fill="#ffd166" /><path d="m108 251 8-8m181-156 8 8M83 274l9-4" stroke="#aa8cf4" strokeWidth="4" strokeLinecap="round" /></g>; }

function hasAccessory(accessories: readonly DroppyAccessory[], accessory: DroppyAccessory): boolean {
  return accessories.includes(accessory);
}

// Joint placement belongs to fixed SVG wrappers. Animated groups have a local (0, 0) pivot.
// Descendant geometry is expressed relative to its nearest joint so every segment follows its parent.
function WelcomeArms({ id }: { readonly id: string }) {
  return (
    <g className="droppy-welcome-arms">
      <g className="droppy-shoulder-anchor" transform="translate(139 293)">
        <g className="droppy-arm droppy-arm-left">
          <g className="droppy-upperarm droppy-upperarm-left">
            <path d="M 4 -12 C -9 -15 -20 -9 -27 2 L -40 22 Q -43 31 -34 37 Q -25 42 -17 34 L 8 12 Z" fill="#3e315e" />
            <path d="M 2 -11 C -9 -13 -18 -7 -23 3 L -35 22 Q -38 29 -31 33 Q -24 36 -18 30 L 6 9 Z" fill={`url(#${id}-panel)`} stroke="#9f8dce" strokeWidth="2" />
            <path d="M -16 -2 Q -7 -8 1 -3" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" />
            <g className="droppy-elbow-anchor" transform="translate(-29 25)">
              <g className="droppy-elbow-left">
                <ellipse rx="12" ry="12" fill="#241a3a" />
                <ellipse rx="8" ry="9" fill="#65518d" stroke="#ad9bd9" strokeWidth="2" />
                <ellipse className="droppy-joint-core" rx="4" ry="5" fill="#231b3c" />
                <path d="M-3-4v8" stroke="#57dce6" strokeWidth="2" />
              </g>
              <g className="droppy-forearm droppy-forearm-left">
                <path d="M 1 3 C -9 -1 -15 -9 -17 -20 L -22 -42 C -24 -54 -17 -63 -6 -64 C 5 -65 12 -57 13 -45 L 16 -20 C 17 -9 11 0 1 3 Z" fill="#302449" />
                <path d="M -1 -2 C -9 -6 -12 -13 -13 -21 L -18 -41 C -20 -51 -14 -59 -5 -60 C 4 -61 9 -54 10 -44 L 13 -20 Q 13 -9 3 -2 Z" fill={`url(#${id}-helmet)`} stroke="#9685c6" strokeWidth="2" />
                <path d="M -11 -48 Q -6 -53 4 -51 L 9 -22 Q 9 -13 2 -8 Q -6 -11 -8 -20 Z" fill="#d9d0f1" />
                <path d="M -14 -42 Q -10 -45 -5 -45" stroke="#fff" strokeWidth="3" strokeLinecap="round" />
                <g className="droppy-wrist-anchor" transform="translate(-5 -36)">
                  <g className="droppy-wrist-left" transform="rotate(-10)">
                    <ellipse rx="14" ry="10" fill="#34244e" />
                    <ellipse rx="11" ry="8" fill={`url(#${id}-helmet-edge)`} stroke="#a99bd8" strokeWidth="2" />
                    <ellipse rx="7" ry="5" fill="#4b3674" />
                    <path d="M-7-5 Q0-8 7-5" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
                  </g>
                  <g className="droppy-hand droppy-hand-left droppy-hand-thumbs">
                    <path d="M -42 -7 C -48 -15 -46 -29 -39 -37 L -29 -47 Q -23 -52 -15 -49 L 3 -42 Q 14 -38 14 -29 L 13 3 Q 10 15 -1 18 L -25 14 Q -38 11 -42 -7 Z" fill="#312448" />
                    <path d="M -39 -10 C -44 -18 -41 -29 -35 -35 L -25 -44 Q -20 -47 -14 -44 L 1 -38 Q 9 -35 9 -28 L 8 0 Q 6 10 -2 12 L -23 9 Q -35 6 -39 -10 Z" fill={`url(#${id}-helmet)`} stroke="#b2a4db" strokeWidth="2" />
                    <path d="M -35 -15 Q -37 -24 -29 -31 L -21 -36 Q -14 -39 -7 -35 L -1 -31" fill="none" stroke="#fff" strokeWidth="3" strokeOpacity=".92" strokeLinecap="round" />
                    <path d="M -30 4 Q -15 12 0 7" fill="none" stroke="#8f7abb" strokeWidth="2" />
                    <g className="droppy-thumb">
                      <path d="M -33 -31 L -35 -54 Q -36 -64 -27 -68 Q -17 -72 -11 -65 Q -7 -60 -9 -52 L -13 -33 Z" fill="#271d3e" />
                      <path d="M -29 -35 L -31 -54 Q -32 -61 -25 -64 Q -18 -67 -14 -62 Q -11 -58 -13 -51 L -16 -35 Z" fill={`url(#${id}-helmet)`} stroke="#a698d5" strokeWidth="2" />
                      <path d="M -29 -56 Q -24 -61 -16 -59" fill="none" stroke="#fff" strokeWidth="2.5" strokeLinecap="round" />
                      <path d="M -31 -36 Q -22 -40 -12 -36" fill="none" stroke="#765f9f" strokeWidth="3" />
                    </g>
                    <g className="droppy-thumb-knuckle">
                      <path d="M -23 -30 Q -18 -35 -11 -32 L 3 -28 Q 10 -25 7 -18 Q 5 -12 -2 -14 L -18 -17 Z" fill="#32234a" />
                      <path d="M -21 -30 Q -15 -33 -10 -30 L 1 -27 Q 6 -24 4 -19 Q 2 -15 -3 -17 L -17 -20 Z" fill={`url(#${id}-panel)`} />
                    </g>
                    <g className="droppy-fist-fingers">
                      <FingerCapsule id={id} className="droppy-finger-one" d="M -27 -23 Q -22 -27 -16 -25 L 3 -21 Q 9 -19 7 -13 Q 5 -8 -1 -9 L -21 -13 Q -27 -14 -27 -19 Z" />
                      <FingerCapsule id={id} className="droppy-finger-two" d="M -28 -9 Q -24 -13 -18 -11 L 0 -7 Q 6 -5 4 1 Q 2 6 -4 4 L -22 1 Q -28 0 -28 -5 Z" />
                      <FingerCapsule id={id} className="droppy-finger-three" d="M -26 4 Q -22 0 -16 2 L -4 5 Q 1 7 -1 12 Q -3 16 -8 15 L -21 12 Q -27 11 -26 4 Z" />
                    </g>
                    <path className="droppy-finger-seams" d="M -8 -24 v 9 m -2 7 v 9 m -2 6 v 6" stroke="#51456d" strokeWidth="2" />
                  </g>
                </g>
              </g>
            </g>
          </g>
          <g className="droppy-shoulder-left">
            <ellipse rx="20" ry="22" fill="#302449" />
            <ellipse rx="15" ry="17" fill={`url(#${id}-helmet-edge)`} stroke="#c8bbef" strokeWidth="2" />
            <ellipse className="droppy-joint-core" rx="9" ry="11" fill="#382752" />
            <path d="M-5-7 Q0-12 5-7" fill="none" stroke="#c7b9f0" strokeWidth="2" strokeLinecap="round" />
          </g>
        </g>
      </g>
      <g className="droppy-shoulder-anchor" transform="translate(261 293)">
        <g className="droppy-arm droppy-arm-right">
          <g className="droppy-upperarm droppy-upperarm-right">
            <path d="M -4 -11 C 10 -14 21 -7 28 6 L 39 26 Q 42 35 33 41 Q 24 46 16 37 L -9 12 Z" fill="#3e315e" />
            <path d="M -2 -10 C 9 -12 18 -6 23 6 L 34 25 Q 37 32 30 36 Q 23 39 17 33 L -7 9 Z" fill={`url(#${id}-panel)`} stroke="#9f8dce" strokeWidth="2" />
            <path d="M 17 -2 Q 9 -8 0 -3" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" />
            <g className="droppy-elbow-anchor" transform="translate(30 31)">
              <g className="droppy-elbow-right">
                <ellipse rx="12" ry="12" fill="#241a3a" />
                <ellipse rx="8" ry="9" fill="#65518d" stroke="#ad9bd9" strokeWidth="2" />
                <ellipse className="droppy-joint-core" rx="4" ry="5" fill="#231b3c" />
                <path d="M-3-4v8" stroke="#57dce6" strokeWidth="2" />
              </g>
              <g className="droppy-forearm droppy-forearm-right">
                <path d="M -5 -4 C 7 -11 17 -19 27 -28 L 40 -37 C 49 -43 59 -39 63 -30 C 67 -22 62 -13 54 -8 L 34 6 C 23 13 11 13 3 7 Z" fill="#302449" />
                <path d="M 3 -4 C 11 -13 19 -19 30 -27 L 42 -34 C 50 -39 57 -35 60 -28 C 63 -21 58 -15 51 -10 L 32 3 C 23 9 13 9 6 4 Z" fill={`url(#${id}-helmet)`} stroke="#9685c6" strokeWidth="2" />
                <path d="M 15 -9 Q 26 -21 45 -30" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" />
                <path d="M 10 3 Q 19 7 27 3" fill="none" stroke="#8e7aba" strokeWidth="2" />
                <g className="droppy-wrist-anchor" transform="translate(46 -25)">
                  <g className="droppy-wrist-right" transform="rotate(34)">
                    <ellipse rx="14" ry="10" fill="#302449" />
                    <ellipse rx="11" ry="8" fill={`url(#${id}-helmet-edge)`} stroke="#a99bd8" strokeWidth="2" />
                    <ellipse rx="7" ry="5" fill="#4b3674" />
                    <path d="M-7-5 Q0-8 7-5" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" />
                  </g>
                  <g className="droppy-hand droppy-hand-right droppy-hand-open">
                    <path d="M -13 4 C -18 -2 -19 -11 -18 -19 C -17 -27 -11 -32 -5 -29 Q 0 -26 -1 -18 L -2 -9 C 3 -18 9 -29 17 -34 Q 25 -39 30 -32 Q 34 -26 28 -19 L 20 -7 C 28 -14 37 -17 43 -12 Q 49 -6 42 0 L 28 8 C 36 5 44 7 46 14 Q 48 21 39 23 L 24 23 C 32 26 36 33 31 39 Q 26 45 18 40 L 6 32 Q -1 28 -8 23 Z" fill="#2f2349" />
                    <path d="M -11 2 C -15 -4 -15 -11 -14 -18 C -13 -24 -9 -27 -5 -25 Q -2 -23 -3 -17 L -5 -3 C 1 -15 9 -27 17 -31 Q 23 -34 27 -29 Q 30 -24 25 -18 L 13 0 C 22 -8 34 -13 40 -9 Q 45 -5 39 0 L 20 12 C 30 8 40 9 42 15 Q 44 20 37 21 L 17 20 C 27 23 33 30 29 35 Q 25 39 19 35 L 3 25 Q -5 21 -11 17 Z" fill={`url(#${id}-helmet)`} stroke="#a99bd8" strokeWidth="2" strokeLinejoin="round" />
                    <path d="M -9 -5 Q -7 -11 -6 -18 M 11 -14 Q 18 -23 23 -26 M 19 3 Q 30 -4 37 -5 M 17 14 Q 28 12 37 15 M 6 25 Q 15 31 23 33" fill="none" stroke="#fff" strokeOpacity=".82" strokeWidth="2.5" strokeLinecap="round" />
                    <g className="droppy-open-fingers">
                      <path d="M 7 -5 Q 15 -18 23 -23 M 13 1 Q 26 -6 35 -7 M 15 8 Q 28 6 37 12 M 10 15 Q 21 21 29 30" fill="none" stroke="#36254f" strokeWidth="10" strokeLinecap="round" />
                      <path d="M 7 -7 Q 15 -20 23 -24 M 13 -1 Q 26 -8 35 -8 M 15 6 Q 28 4 37 11 M 10 13 Q 21 19 29 29" fill="none" stroke={`url(#${id}-panel)`} strokeWidth="7" strokeLinecap="round" />
                      <path d="M 11 -12 l 4 3 m 5 4 4 2 m -7 13 5 1 m -9 9 4 3" stroke="#726293" strokeWidth="1.6" strokeLinecap="round" />
                    </g>
                    <path className="droppy-finger-seams" d="M 0 4 Q 5 7 7 11" fill="none" stroke="#796a9b" strokeWidth="2" />
                  </g>
                </g>
              </g>
            </g>
          </g>
          <g className="droppy-shoulder-right">
            <ellipse rx="20" ry="22" fill="#302449" />
            <ellipse rx="15" ry="17" fill={`url(#${id}-helmet-edge)`} stroke="#c8bbef" strokeWidth="2" />
            <ellipse className="droppy-joint-core" rx="9" ry="11" fill="#382752" />
            <path d="M-5-7 Q0-12 5-7" fill="none" stroke="#c7b9f0" strokeWidth="2" strokeLinecap="round" />
          </g>
        </g>
      </g>
    </g>
  );
}

function FingerCapsule({ id, className, d }: { readonly id: string; readonly className: string; readonly d: string }) {
  return <g className={className}><path d={d} fill="#35264f" stroke="#47335f" strokeWidth="2" /><path d={d} fill={`url(#${id}-panel)`} /><path d={d} fill="none" stroke="#fff" strokeOpacity=".75" strokeWidth="1.5" /></g>;
}

function EarBacking({ id, cx, cy }: { readonly id: string; readonly cx: number; readonly cy: number }) {
  return <g className="droppy-ear-module-back" transform={`translate(${cx} ${cy})`}>
    <ellipse rx="43" ry="54" fill="#2d1a50" stroke="#170e2b" strokeWidth="4" />
    <ellipse rx="37" ry="48" fill="#6f31b4" stroke="#b578ee" strokeWidth="3" />
    <ellipse rx="32" ry="42" fill={`url(#${id}-ear-housing)`} />
    <path d="M-25-23 Q-13-41 8-40" fill="none" stroke="#e3c4ff" strokeWidth="3" strokeLinecap="round" />
  </g>;
}

function EarFace({ id, cx, cy }: { readonly id: string; readonly cx: number; readonly cy: number }) {
  return <g className="droppy-ear-module-front" transform={`translate(${cx} ${cy})`}>
    <ellipse rx="33" ry="43" fill={`url(#${id}-ear-housing)`} stroke="#d9a4ff" strokeWidth="2.5" />
    <ellipse rx="27" ry="36" fill={`url(#${id}-ear-shell)`} stroke="#74609f" strokeWidth="2" />
    <ellipse rx="21" ry="29" fill="#24193c" stroke="#63428e" strokeWidth="3" />
    <ellipse rx="17" ry="25" fill="none" stroke={`url(#${id}-ear-lens)`} strokeWidth="6" />
    <ellipse rx="11" ry="19" fill="#12233a" />
    <ellipse rx="6" ry="13" fill={`url(#${id}-eye)`} opacity=".38" />
    <path d="M-16-28 Q-9-35 1-34" fill="none" stroke="#fff" strokeWidth="3" strokeLinecap="round" />
    <circle cx="20" cy="-29" r="2" fill="#fff" />
  </g>;
}

function StandardArms({ id }: { readonly id: string }) {
  return (
    <g className="droppy-standard-arms">
      <g className="droppy-shoulder-anchor" transform="translate(139 295)">
        <g className="droppy-arm droppy-arm-left">
          <g className="droppy-upperarm droppy-upperarm-left">
            <path d="M 0 -11 C -13 -14 -24 -7 -29 5 L -39 28 C -43 38 -37 48 -27 50 C -18 52 -11 46 -8 38 L 6 14 Z" fill="#8778bf" />
            <path d="M -2 -13 C -14 -15 -22 -8 -26 4 L -36 26 C -40 36 -35 43 -27 45 C -20 46 -15 42 -11 34 L 2 11 Z" fill={`url(#${id}-panel)`} stroke="#a99bd8" strokeWidth="2" />
            <g className="droppy-elbow-anchor" transform="translate(-31 39)">
              <g className="droppy-elbow-left"><circle r="12" fill="#7668a9" /><circle className="droppy-joint-core" r="8" fill={`url(#${id}-panel)`} /><circle r="3" fill="#70dfe7" /></g>
              <g className="droppy-forearm droppy-forearm-left">
                <path d="M -1 -8 C -10 -4 -18 3 -24 11 C -30 19 -27 28 -19 32 C -12 36 -4 33 2 27 L 17 10 Z" fill={`url(#${id}-helmet)`} stroke="#a99bd8" strokeWidth="2" />
                <path d="M -5 8 Q -13 13 -18 20" fill="none" stroke="#fff" strokeOpacity=".8" strokeWidth="3" strokeLinecap="round" />
                <g className="droppy-wrist-anchor" transform="translate(-15 21)">
                  <g className="droppy-wrist-left"><ellipse rx="10" ry="8" fill="#7668a9" /><ellipse rx="7" ry="5" fill={`url(#${id}-panel)`} /></g>
                  <g className="droppy-hand droppy-hand-left"><path d="M -8 -10 C -15 -13 -21 -9 -22 -3 C -24 3 -20 10 -13 12 L -2 14 C 4 14 9 10 10 4 C 11 -2 7 -6 2 -7 L -2 -8 C -4 -12 -6 -13 -8 -10 Z" fill={`url(#${id}-helmet)`} stroke="#9f91d2" strokeWidth="2" /><path className="droppy-finger-seams" d="M -15 -1 q 5 -3 8 1 m 2 7 q 4 2 7 0" fill="none" stroke="#b8addd" strokeWidth="2" strokeLinecap="round" /></g>
                </g>
              </g>
            </g>
          </g>
          <g className="droppy-shoulder-left"><circle r="16" fill="#8979be" /><circle className="droppy-joint-core" r="11" fill={`url(#${id}-panel)`} stroke="#b6a9e1" strokeWidth="2" /><circle r="4" fill="#b5e9ec" /></g>
        </g>
      </g>
      <g className="droppy-shoulder-anchor" transform="translate(261 295)">
        <g className="droppy-arm droppy-arm-right">
          <g className="droppy-upperarm droppy-upperarm-right">
            <path d="M 0 -11 C 13 -14 24 -7 29 5 L 39 28 C 43 38 37 48 27 50 C 18 52 11 46 8 38 L -6 14 Z" fill="#8778bf" />
            <path d="M 2 -13 C 14 -15 22 -8 26 4 L 36 26 C 40 36 35 43 27 45 C 20 46 15 42 11 34 L -2 11 Z" fill={`url(#${id}-panel)`} stroke="#a99bd8" strokeWidth="2" />
            <g className="droppy-elbow-anchor" transform="translate(31 39)">
              <g className="droppy-elbow-right"><circle r="12" fill="#7668a9" /><circle className="droppy-joint-core" r="8" fill={`url(#${id}-panel)`} /><circle r="3" fill="#70dfe7" /></g>
              <g className="droppy-forearm droppy-forearm-right">
                <path d="M 1 -8 C 10 -4 18 3 24 11 C 30 19 27 28 19 32 C 12 36 4 33 -2 27 L -17 10 Z" fill={`url(#${id}-helmet)`} stroke="#a99bd8" strokeWidth="2" />
                <path d="M 5 8 Q 13 13 18 20" fill="none" stroke="#fff" strokeOpacity=".8" strokeWidth="3" strokeLinecap="round" />
                <g className="droppy-wrist-anchor" transform="translate(15 21)">
                  <g className="droppy-wrist-right"><ellipse rx="10" ry="8" fill="#7668a9" /><ellipse rx="7" ry="5" fill={`url(#${id}-panel)`} /></g>
                  <g className="droppy-hand droppy-hand-right"><path d="M 8 -10 C 15 -13 21 -9 22 -3 C 24 3 20 10 13 12 L 2 14 C -4 14 -9 10 -10 4 C -11 -2 -7 -6 -2 -7 L 2 -8 C 4 -12 6 -13 8 -10 Z" fill={`url(#${id}-helmet)`} stroke="#9f91d2" strokeWidth="2" /><path className="droppy-finger-seams" d="M 15 -1 q -5 -3 -8 1 m -2 7 q -4 2 -7 0" fill="none" stroke="#b8addd" strokeWidth="2" strokeLinecap="round" /></g>
                </g>
              </g>
            </g>
          </g>
          <g className="droppy-shoulder-right"><circle r="16" fill="#8979be" /><circle className="droppy-joint-core" r="11" fill={`url(#${id}-panel)`} stroke="#b6a9e1" strokeWidth="2" /><circle r="4" fill="#b5e9ec" /></g>
        </g>
      </g>
    </g>
  );
}
