# Connect AudD

AudD is an optional song-recognition provider. With it, the Pin can answer
**“What song is this?”** about music playing around you.

**Provider details checked December 2026** against the
[AudD API documentation](https://docs.audd.io/) and [audd.io](https://audd.io/).

## What this enables

- Ask the Pin which song is playing nearby and hear its title and artist.

Song recognition is a Luma addition; the stock Pin had none. It needs a Pin
release that includes it and the Pin activated for your server. It does not
identify what the Pin itself is playing from your music service; ask for the
music queue for that.

## Checklist

- [ ] You can create an AudD account.
- [ ] You can sign in to Center as the operator.

## Create an API token

1. Open the [AudD dashboard](https://dashboard.audd.io) and sign up.
2. Copy the API token it shows.

## Add it to Luma

1. In Center, open **Settings → Assistant & voice**.
2. Expand **Search & maps**.
3. Paste the token into **AudD API token**.
4. Choose **Test AudD**. Testing also saves every pending change on this page.

   You see: **AudD accepted the token.** Luma sends two seconds of silence,
   which matches no song; the test passes when AudD accepts the token.

After a successful save, Center clears the field and marks it configured. It
never reads the saved token back into the browser.

## Verify the whole path

1. Play a well-known song on a speaker near the Pin.
2. Touch and hold the touchpad and ask: **“What song is this?”**
3. Keep the music playing. The Pin listens for six seconds.

   You hear: **“That is** *title* **by** *artist***.”**

## Costs and limits

**Checked December 2026.** AudD states that the first 300 requests are free
within 14 days of signing up, with no credit card. After that its listed price
is $5 a month including 1,000 requests, and $0.005 for each further request.
Check [audd.io](https://audd.io/) for current pricing.

Each song question uses one request, and so does each Center test. Luma makes
no background requests.

## What Luma sends

When you ask, the Pin records six seconds of 16 kHz mono audio, signs it with
its device key, and uploads it to your Cosmos server, which checks the
signature and that the Pin is paired. Cosmos then sends AudD an HTTPS POST
with:

- the saved API token; and
- the recording as a WAV file.

Luma does not send your account ID, Pin ID, or location. The recording
includes whatever the microphone heard in those six seconds, speech included.
Neither the Pin nor Cosmos stores or logs it. AudD states that it fingerprints
uploaded audio and then discards it.

The token stays in Cosmos and never goes to the Pin.

## Troubleshooting

<details>
<summary><strong>“Song recognition is not connected.”</strong></summary>

No token is saved, or AudD refused it or it is out of requests. Paste the
token again from the AudD dashboard and choose **Test AudD**.

</details>

<details>
<summary><strong>“I could not recognise a song in what I heard.”</strong></summary>

AudD matched nothing. Move closer to the music, wait for a part with clear
instruments or vocals, and ask again. Live performances and humming do not
match.

</details>

<details>
<summary><strong>“I could not listen just now.”</strong></summary>

The Pin could not record, or recorded only silence. Ask again after the
previous answer has finished.

</details>

<details>
<summary><strong>The Pin says nothing, or says it cannot listen for songs yet</strong></summary>

The Pin runs a release without song recognition. Install the latest Pin
release.

</details>

## Rotate or remove the token

Paste a new token into **AudD API token** and choose **Test AudD**. To
disconnect, choose **Remove** beside **AudD API token**, then **Save changes**.
