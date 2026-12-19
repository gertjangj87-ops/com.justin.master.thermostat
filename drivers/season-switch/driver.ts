import Homey from 'homey';

const GLOBAL_SEASON_SWITCH_ID = 'global-season-switch';

class SeasonSwitchDriver extends Homey.Driver {
  public async onInit(): Promise<void> {
    this.log('SeasonSwitchDriver initialized');
  }

  public async onPairListDevices() {
    return [
      {
        name: 'Season Mode',
        data: {
          id: GLOBAL_SEASON_SWITCH_ID,
        },
      },
    ];
  }
}

module.exports = SeasonSwitchDriver;
