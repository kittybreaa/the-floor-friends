# THE FLOOR: FRIENDS v2

## Deploy on Render
- Create a Web Service from this repository.
- Build command: `npm install`
- Start command: `npm start`
- Add environment variable `UNSPLASH_ACCESS_KEY` in Render (never commit the real key).

The app serves `index.html` from the repository root. Unsplash search runs server-side. The host reviews, removes, and manually orders images from easiest to hardest before starting.

## Game rules
- Host creates a room; other players join with the code.
- Two random non-host players are selected for the duel.
- Each player starts with 60 seconds of personal time.
- Only the active player's clock decreases.
- Host confirms a correct spoken answer; the image and turn move to the opponent.
- Active player can pass; 3 seconds are deducted and the turn moves to the opponent.
- First player to run out of time loses.
